using System.Net.WebSockets;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using Microsoft.AspNetCore.Http.Features;
using Microsoft.AspNetCore.Mvc;
using Microsoft.Extensions.FileProviders;
using TerraTeklaServer;

var builder = WebApplication.CreateBuilder(new WebApplicationOptions
{
    Args = args,
    // A Windows service starts in System32, so anchor everything to the install folder.
    ContentRootPath = AppContext.BaseDirectory,
    WebRootPath = Path.Combine(AppContext.BaseDirectory, "wwwroot"),
});
builder.Host.UseWindowsService(o => o.ServiceName = "TerraTeklaServer");
// A stop (deploy, restart) waits at most this long for open requests before cutting them off.
builder.Services.Configure<HostOptions>(o => o.ShutdownTimeout = TimeSpan.FromSeconds(10));
// Same keys as the environment variables in docs/SETUP.md. The Windows service reads this file, and
// the admin page's Settings write to it (SETTINGS_FILE only moves it, for tests).
var settingsPath = builder.Configuration["SETTINGS_FILE"] is { Length: > 0 } custom
    ? Path.GetFullPath(custom, AppContext.BaseDirectory)
    : Path.Combine(AppContext.BaseDirectory, "local.settings.json");
builder.Configuration.AddJsonFile(settingsPath, optional: true, reloadOnChange: false);
var settings = Settings.From(builder.Configuration);
var serverStats = new ServerStats();
var powerFabCalls = new PowerFabCalls();
var scanTimes = new ScanTimes();
builder.Logging.AddProvider(new StatsLoggerProvider(serverStats));

builder.Services.AddSingleton(settings);
builder.Services.AddSingleton(serverStats);
builder.Services.AddSingleton(new SettingsFile(settingsPath, builder.Configuration));
builder.Services.AddSingleton<AdminLock>();
builder.Services.AddSingleton<Updater>();
builder.Services.AddSingleton(settings.Photos);
builder.Services.AddSingleton<PhotoStore>();
builder.Services.AddSingleton<PhotoBrowser>();
builder.Services.AddSingleton<Store>();
builder.Services.AddSingleton<Hub>();
builder.Services.AddHttpClient("conversion", c => c.Timeout = TimeSpan.FromSeconds(90));
var uploadLimit = settings.Photos.MaxBytes * settings.Photos.MaxFiles + 1024 * 1024;
builder.Services.Configure<FormOptions>(o => o.MultipartBodyLengthLimit = uploadLimit);
// A load's stacks go to the app as JSON on every change, and a load can hold thousands of pieces:
// compressed, that is about a tenth of the bytes over the shop Wi-Fi.
builder.Services.AddResponseCompression(o =>
{
    o.EnableForHttps = true;
    o.MimeTypes = [.. Microsoft.AspNetCore.ResponseCompression.ResponseCompressionDefaults.MimeTypes, "application/problem+json", "application/manifest+json"];
});
builder.Services.AddCors(options => options.AddDefaultPolicy(policy =>
    policy.WithOrigins(settings.CorsOrigins).WithHeaders("Authorization", "Content-Type", "X-Terra-Device", "X-Terra-Version", AdminLock.Header).WithMethods("GET", "POST", "PUT", "DELETE")));

var app = builder.Build();
var store = app.Services.GetRequiredService<Store>();
var hub = app.Services.GetRequiredService<Hub>();
var photos = app.Services.GetRequiredService<PhotoStore>();
var browser = app.Services.GetRequiredService<PhotoBrowser>();
var settingsFile = app.Services.GetRequiredService<SettingsFile>();
var adminLock = app.Services.GetRequiredService<AdminLock>();
var updater = app.Services.GetRequiredService<Updater>();
var version = typeof(Store).Assembly.GetName().Version?.ToString(3) ?? "0.0.0";

if (settings.AccessKey == "")
    app.Logger.LogWarning("ACCESS_KEY is empty: anyone who can reach this server can use it. Set it in local.settings.json.");
if (settings.ConversionUrl == "")
    app.Logger.LogWarning("CONVERSION_URL is empty: PowerFab can't be reached. Set it to tekla-conversion-layer's address.");
if (settings.ClientRoot == "" || !File.Exists(Path.Combine(settings.ClientRoot, "index.html")))
    app.Logger.LogWarning("CLIENT_ROOT ({Root}) has no index.html: the iPad app isn't being served.", settings.ClientRoot);

if (adminLock.EnsureCode(AdminLock.CodeFilePath(settings.DataDir)) is not null)
    app.Logger.LogWarning("Admin code: see {File}.", AdminLock.CodeFilePath(settings.DataDir));

hub.Changed += () => hub.Broadcast(new { type = "devices", devices = DeviceList() });
browser.ReadPowerFabJobs = async ct =>
{
    if (settings.ConversionUrl == "")
        return null;
    var reply = await PowerFabAsync(app.Services.GetRequiredService<IHttpClientFactory>(), "ProductionControlJob_Get", "{}", ct);
    if (reply.Error is not null || reply.Status >= 400)
        return null;
    return PowerFabJobs(JsonNode.Parse(reply.Body)).Select(j => (j.Number, j.Description)).ToList();
};
// Tell every iPad a new app is on the server, so it can offer to reload.
updater.ClientUpdated += v => hub.Broadcast(new { type = "client-updated", version = v });

app.UseRequestStats(serverStats);
app.UseResponseCompression();
app.UseCors();
app.UseWebSockets(new WebSocketOptions { KeepAliveInterval = TimeSpan.FromSeconds(20) });

// ---- The iPad app (terra-tekla-client, from CLIENT_ROOT) and the admin page (/admin) -------------

app.UseDefaultFiles();
app.UseStaticFiles(new StaticFileOptions
{
    OnPrepareResponse = c => c.Context.Response.Headers.CacheControl = "no-cache",
    ContentTypeProvider = ClientContentTypes(),
});
if (settings.ClientRoot != "" && Directory.Exists(settings.ClientRoot))
{
    var client = new PhysicalFileProvider(settings.ClientRoot);
    app.UseDefaultFiles(new DefaultFilesOptions { FileProvider = client });
    app.UseStaticFiles(new StaticFileOptions
    {
        FileProvider = client,
        ServeUnknownFileTypes = false,
        // The app's service worker keeps its own copy for offline use; the browser must always ask
        // this server, so a `git pull` of the client shows up on the next launch.
        OnPrepareResponse = c => c.Context.Response.Headers.CacheControl = "no-cache",
        ContentTypeProvider = ClientContentTypes(),
    });
}
else
{
    app.MapGet("/", () => Results.Content("""
        <!doctype html><meta charset="utf-8"><title>TERRA server</title>
        <body style="background:#121212;color:#f0f0f0;font:18px system-ui;padding:2rem">
        <h1>TERRA server is running</h1>
        <p>The iPad app isn't set up here yet: set <code>CLIENT_ROOT</code> to a copy of terra-tekla-client and restart.</p>
        <p><a style="color:#ffb000" href="admin/">Open the admin page</a></p>
        """, "text/html"));
}

// No key needed: only says the server is up. The admin page's details come from /api/status.
app.MapGet("/health", () => new { status = "ok", version });

// ---- Live connection --------------------------------------------------------------------------

// Opens with {"type":"hello","key":"...","deviceId":"...","kind":"ipad"|"admin","version":"0.13.1"}.
app.Map("/ws", async (HttpContext http) =>
{
    if (!http.WebSockets.IsWebSocketRequest)
        return Results.BadRequest("WebSocket only.");
    // Compressed (permessage-deflate, when the browser offers it): a load's stacks are mostly the same text over and over.
    var socket = await http.WebSockets.AcceptWebSocketAsync(new WebSocketAcceptContext { DangerousEnableCompression = true });
    // Live connections stay open for hours; end them as soon as the service is asked to stop,
    // or the stop waits on every connected iPad.
    using var stop = CancellationTokenSource.CreateLinkedTokenSource(http.RequestAborted, app.Lifetime.ApplicationStopping);
    var hello = await ReadHelloAsync(socket, stop.Token);
    if (hello is null || !KeyOk(LoadOps.Str(hello, "key")))
    {
        await socket.CloseAsync((WebSocketCloseStatus)4401, "The access key was refused.", CancellationToken.None);
        return Results.Empty;
    }
    var kind = LoadOps.Str(hello, "kind") == "admin" ? "admin" : "ipad";
    var deviceId = kind == "ipad" ? CleanDeviceId(LoadOps.Str(hello, "deviceId")) : null;
    Device? device = null;
    if (deviceId is not null)
        device = store.Touch(deviceId, http.Connection.RemoteIpAddress?.ToString(), http.Request.Headers.UserAgent, LoadOps.Str(hello, "version")).Device;
    await hub.RunAsync(socket, device?.Id ?? deviceId, kind, new { type = "welcome", device, devices = DeviceList(), serverVersion = version, photosEnabled = settings.Photos.Enabled }, stop.Token);
    return Results.Empty;
});

// ---- Photo explorer (read only; without the access key unless PHOTOS_PUBLIC is false) -----------
// With the key it also says where each job, load and photo is stored. Deleting is the admin board's
// (DELETE /api/admin/photos/...).

var browse = app.MapGroup("/api/browse").AddEndpointFilter(async (context, next) =>
{
    var http = context.HttpContext;
    if (!settings.Photos.Enabled)
        return PhotosDisabled();
    var header = http.Request.Headers.Authorization.ToString();
    var keyed = header.StartsWith("Bearer ", StringComparison.Ordinal) && KeyOk(header[7..]);
    if (!keyed && !settings.Photos.Public)
        return Results.Problem("The access key was refused.", statusCode: 401);
    http.Items["keyed"] = keyed;
    return await next(context);
});

browse.MapGet("/", (HttpContext http, CancellationToken ct) => PhotosAsync(async () =>
{
    var keyed = Keyed(http);
    var jobs = await browser.JobsAsync(ct);
    return Results.Json(new
    {
        keyed,
        jobs = jobs.Select(j => new { job = j.Job, description = j.Description, loads = j.Loads, photos = j.Photos, lastAt = j.LastAt, folder = keyed ? j.Folder : null }),
    });
}));

browse.MapGet("/{job}", (string job, HttpContext http) => PhotosAsync(() =>
{
    job = PhotoStore.CleanName(job, "Job");
    var keyed = Keyed(http);
    var loads = browser.Loads(job);
    return Task.FromResult(Results.Json(new
    {
        keyed,
        job,
        folder = keyed ? browser.FolderOf(job) : null,
        loads = loads.Select(l => new { load = l.Load, photos = l.Photos, lastAt = l.LastAt, folder = keyed ? l.Folder : null }),
    }));
}));

browse.MapGet("/{job}/{load}", (string job, string load, HttpContext http) => PhotosAsync(() =>
{
    var keyed = Keyed(http);
    var meta = store.Photos(job, load);
    var devices = DeviceLookup();
    var folder = photos.LoadFolder(job, load);
    var files = photos.List(job, load).Select(f =>
    {
        meta.TryGetValue(f.Name, out var m);
        var who = PhotoWho(m, devices, folder, f.Name);
        return new
        {
            name = f.Name,
            bytes = f.Bytes,
            modified = f.Modified,
            takenAt = m?.TakenAt,
            mark = m?.Mark,
            by = who.By,
            user = who.User,
            byGuess = who.Guess,
            byId = keyed ? m?.DeviceId : null,
            color = who.Color,
            path = keyed ? Path.Combine(folder, f.Name) : null,
        };
    });
    return Task.FromResult(Results.Json(new { keyed, job, load, folder = keyed ? folder : null, files }));
}));

browse.MapGet("/{job}/{load}/{name}", (string job, string load, string name, HttpResponse response) => PhotosAsync(() =>
{
    var file = photos.Find(job, load, name);
    response.Headers.XContentTypeOptions = "nosniff";
    response.Headers.CacheControl = "private, max-age=3600";
    return Task.FromResult(Results.File(file.FullName, PhotoStore.ContentType(file.Name), enableRangeProcessing: true));
}));

// ---- API (every route needs the access key) ---------------------------------------------------

var api = app.MapGroup("/api").AddEndpointFilter(async (context, next) =>
{
    var header = context.HttpContext.Request.Headers.Authorization.ToString();
    var presented = header.StartsWith("Bearer ", StringComparison.Ordinal) ? header[7..] : "";
    if (!KeyOk(presented))
        return Results.Problem("The access key was refused.", statusCode: 401);
    if (CleanDeviceId(context.HttpContext.Request.Headers["X-Terra-Device"].ToString()) is { } device)
        RememberDevice(context.HttpContext, store.ResolveDeviceId(device));
    return await next(context);
});

// PowerFab, through tekla-conversion-layer. The app sends exactly what it used to send to the
// conversion layer; this server adds the conversion layer's key, which never leaves the server.
api.MapPost("/powerfab/{command}", async (string command, HttpContext http, IHttpClientFactory factory) =>
{
    if (settings.ConversionUrl == "")
        return Results.Problem("This server has no CONVERSION_URL, so PowerFab can't be reached.", statusCode: 502);
    if (!System.Text.RegularExpressions.Regex.IsMatch(command, "^[A-Za-z0-9_]{1,80}$"))
        return Results.Problem("That isn't a PowerFab command name.", statusCode: 400);
    var me = Me(http);
    using var body = new StreamReader(http.Request.Body);
    var json = await body.ReadToEndAsync(http.RequestAborted);
    var reply = await PowerFabAsync(factory, command, json, http.RequestAborted, me?.Name);
    return reply.Error is { } error
        ? Results.Problem(error, statusCode: 502)
        : Results.Content(reply.Body, reply.ContentType ?? "application/json", Encoding.UTF8, reply.Status);
});

// The admin page's Jobs: every job PowerFab lets this server's API user reach (the same list the iPads
// pick from), with what this server has for each and where its photos go.
api.MapGet("/jobs/powerfab", async (IHttpClientFactory factory, CancellationToken ct) =>
{
    var mine = store.Jobs().ToDictionary(j => j.Job, StringComparer.OrdinalIgnoreCase);
    List<(string Number, string Description, string Location)> found = [];
    string? error = null;
    if (settings.ConversionUrl == "")
        error = "This server has no CONVERSION_URL, so PowerFab can't be reached.";
    else
    {
        var reply = await PowerFabAsync(factory, "ProductionControlJob_Get", "{}", ct);
        error = reply.Error ?? (reply.Status >= 400 ? $"PowerFab answered {reply.Status}: {Trim(reply.Body, 300)}" : null);
        if (error is null)
        {
            try
            {
                found = PowerFabJobs(JsonNode.Parse(reply.Body));
            }
            catch (JsonException ex)
            {
                error = $"PowerFab's job list couldn't be read: {ex.Message}";
            }
        }
    }
    var rows = found.Select(j => (j.Number, j.Description, j.Location, InPowerFab: true))
        // Jobs the server has something for (stacks, piece codes, a BOM) that PowerFab didn't list:
        // a job set up ahead of PowerFab access, say.
        .Concat(mine.Keys.Concat(store.CodeJobs().Select(c => c.Job)).Concat(store.BomJobs().Select(b => b.Job))
            .Distinct(StringComparer.OrdinalIgnoreCase)
            .Where(k => !found.Any(f => f.Number.Equals(k, StringComparison.OrdinalIgnoreCase))).Select(k => (Number: k, Description: "", Location: "", InPowerFab: false)))
        .OrderByDescending(j => j.Number, NumericOrder.Instance)
        .Select(j =>
        {
            mine.TryGetValue(j.Number, out var m);
            string? folder = null, rule = null, folderError = null;
            if (settings.Photos.Enabled)
            {
                try
                {
                    (folder, rule) = photos.JobFolder(j.Number);
                }
                catch (Exception ex) when (ex is BadNameException or PhotoRulesException)
                {
                    folderError = ex.Message;
                }
            }
            return new
            {
                job = j.Number, description = j.Description, location = j.Location, inPowerFab = j.InPowerFab,
                loads = m.Loads, pieces = m.Pieces, lastAt = m.LastAt, photoFolder = folder, photoRule = rule, photoError = folderError,
            };
        });
    return Results.Json(new { ok = error is null, error, fetchedAt = DateTime.UtcNow, photosEnabled = settings.Photos.Enabled, jobs = rows });
});

// This device: who it is (made the first time it is seen, as "User N"). Its name and colour are set
// on the admin board only (PUT /api/admin/devices/{id}), never by the device itself.
api.MapGet("/me", (HttpContext http) => Results.Json(Me(http, required: true)));
api.MapPut("/me", () => Results.Problem("An iPad's name and colour are set on the admin board.", statusCode: 403));

// A quick "is everything up" for the admin page's front page. The details (folders, database, load,
// errors) are in /api/admin/stats, behind the admin code.
api.MapGet("/status", async (IHttpClientFactory http) => new
{
    version,
    accessKeySet = settings.AccessKey != "",
    client = new { served = File.Exists(Path.Combine(settings.ClientRoot, "index.html")), version = ClientVersion() },
    photosEnabled = settings.Photos.Enabled,
    conversion = await ConversionHealth(http, settings.ConversionUrl),
    adminPinSet = adminLock.PinSet,
});

api.MapGet("/devices", () => DeviceList());

// A newly installed app (its storage, so its id, is new) saying which iPad it is: this device is
// merged into {"into": "<device id>"} and the app carries on as that one. Only for a device first
// seen in the last day; an older one is merged on the admin board, with the admin code.
api.MapPost("/devices/claim", async (DeviceMerge body, HttpContext http) =>
{
    var me = Me(http, required: true)!;
    if (DateTime.TryParse(me.CreatedAt, null, System.Globalization.DateTimeStyles.RoundtripKind, out var made) && DateTime.UtcNow - made.ToUniversalTime() > NewDeviceWindow)
        return Results.Problem("This iPad has been in use for over a day. Merge it on the admin board (Devices), with the admin code.", statusCode: 403);
    return await DeviceMergeAsync(me.Id, body.Into, me);
});

api.MapGet("/jobs", () => store.Jobs().Select(j => new { job = j.Job, loads = j.Loads, pieces = j.Pieces, lastAt = j.LastAt }));
api.MapGet("/jobs/{job}/loads", async (string job) => await store.ForJobAsync(job));
api.MapGet("/loads/{loadId}", async (string loadId, string? job, string? number) =>
    await store.GetAsync(loadId, job ?? "", number ?? ""));

// One change to a load's stacks. Body: {"op": "...", "opId": "...", "job": "...", "loadNumber": "...", ...}
// (the operations are listed in docs/SETUP.md). Answers the load as it now is, and sends it to every
// other connected iPad.
api.MapPost("/loads/{loadId}/ops", async (string loadId, JsonObject op, HttpContext http) =>
{
    var me = Me(http, required: true)!;
    try
    {
        var (state, changed, activity) = await store.ApplyAsync(loadId, LoadOps.Str(op, "job"), LoadOps.Str(op, "loadNumber"), op, me);
        if (changed)
            hub.BroadcastLoad(state, me.Id, LoadOps.Str(op, "op"));
        if (activity.Count > 0)
            hub.Broadcast(new { type = "activity", items = activity });
        return Results.Json(new { state, changed }, Json.Options);
    }
    catch (OpException ex)
    {
        return Results.Problem(ex.Message, statusCode: 400);
    }
});

// Several changes to one load in one go, applied in order: how the app sends what it has queued
// (fast scanning, or catching up after being offline). Body: {"job", "loadNumber", "ops": [op, ...]}.
// Answers the load as it now is and, per operation, {opId, changed, error}: one the load refuses
// is skipped with its reason, and the rest still apply.
api.MapPost("/loads/{loadId}/ops/batch", async (string loadId, JsonObject body, HttpContext http) =>
{
    var me = Me(http, required: true)!;
    if (body["ops"] is not JsonArray list || list.Count == 0)
        return Results.Problem("\"ops\" must be a list of operations.", statusCode: 400);
    var ops = new List<JsonObject>(list.Count);
    foreach (var node in list)
    {
        if (node is not JsonObject op)
            return Results.Problem("Every operation is an object.", statusCode: 400);
        ops.Add(op);
    }
    try
    {
        var job = LoadOps.Str(body, "job") is { Length: > 0 } j ? j : LoadOps.Str(ops[0], "job");
        var number = LoadOps.Str(body, "loadNumber") is { Length: > 0 } n ? n : LoadOps.Str(ops[0], "loadNumber");
        var (state, changed, activity, results) = await store.ApplyManyAsync(loadId, job, number, ops, me);
        if (changed)
        {
            var names = ops.Select((op, i) => (op, i)).Where(x => results[x.i].Changed).Select(x => LoadOps.Str(x.op, "op")).ToList();
            hub.BroadcastLoad(state, me.Id, names.FirstOrDefault(Hub.PowerFabOps.Contains) ?? names.LastOrDefault() ?? "");
        }
        if (activity.Count > 0)
            hub.Broadcast(new { type = "activity", items = activity });
        return Results.Json(new { state, changed, results = results.Select(r => new { opId = r.OpId, changed = r.Changed, error = r.Error }) }, Json.Options);
    }
    catch (OpException ex)
    {
        return Results.Problem(ex.Message, statusCode: 400);
    }
});

// How long the last scans took on a device (the app's js/scan-timing.js), for the admin board's
// Server page (docs/SPEED.md). Body: {"scans": [{id, mark, at, ahead, waitMs, totalMs, ok, error, steps}]}.
api.MapPost("/diag/scans", (ScanTimes.Batch body, HttpContext http) =>
{
    var me = Me(http, required: true)!;
    return Results.Json(new { kept = scanTimes.Add(me, body.Scans ?? []) });
});

// ---- Piece codes (docs/PIECE-CODES.md) --------------------------------------------------------

object? BomMatch(string job, List<CodeLine> lines)
{
    var marks = store.Bom(job).Select(r => r.Mark).ToHashSet(StringComparer.OrdinalIgnoreCase);
    if (marks.Count == 0 || lines.Count == 0) return null;
    var listMarks = lines.Select(l => l.Mark).Distinct(StringComparer.OrdinalIgnoreCase).ToList();
    return new { marks = listMarks.Count, inBom = listMarks.Count(marks.Contains) };
}

static object CodeView(PieceCode c) => new { id = c.Id, code = c.Code, mark = c.Mark, sequence = c.Sequence, source = c.Source, status = c.Status };

// A job's piece code settings and its codes added after `since` (the app keeps a copy and asks for
// what is new). `last` is the newest code's id: the next `since`.
api.MapGet("/jobs/{job}/codes", (string job, long? since) =>
{
    var codes = store.Codes(job, since ?? 0);
    return Results.Json(new { job, settings = store.CodeSettings(job), count = store.CodeCount(job), codes = codes.Select(CodeView), last = codes.Count > 0 ? codes[^1].Id : since ?? 0 }, Json.Options);
});

// Every piece of a job by its code, and where each is: load, stack, who scanned it and when, truck
// checked or not. A piece with no load isn't loaded. ?mark= narrows it to one mark.
api.MapGet("/jobs/{job}/pieces", (string job, string? mark) =>
{
    var key = mark is null ? null : CodeList.CleanMark(mark);
    var pieces = store.PiecesOfJob(job).Where(p => key is null || string.Equals(CodeList.CleanMark(p.Mark), key, StringComparison.OrdinalIgnoreCase)).ToList();
    return Results.Json(new
    {
        job,
        count = pieces.Count,
        loaded = pieces.Count(p => p.LoadId is not null && !p.Pending),
        pieces = pieces.Select(p => new
        {
            code = p.Code, mark = p.Mark, sequence = p.Sequence, listed = p.Listed,
            load = p.LoadId is null ? null : new { loadId = p.LoadId, loadNumber = p.LoadNumber, stack = p.StackName },
            scannedAt = p.ScannedAt, scannedBy = p.DeviceName ?? p.ScannedBy, pending = p.Pending, @checked = p.Checked,
        }),
    }, Json.Options);
});

// One code: its mark, and the load it is on (if a row has it).
api.MapGet("/jobs/{job}/codes/{code}", (string job, string code) =>
{
    var found = store.FindCode(job, code);
    var on = store.CodeOnLoad(job, code);
    if (found is null && on is null)
        return Results.Problem($"No piece code {code} on job {job}.", statusCode: 404);
    return Results.Json(new
    {
        code = found?.Code ?? code,
        mark = found?.Mark ?? on?.Mark,
        sequence = found?.Sequence,
        source = found?.Source,
        status = found?.Status,
        load = on is { } o ? new { loadId = o.LoadId, loadNumber = o.LoadNumber } : null,
    }, Json.Options);
});

// Pairs a code the list doesn't have with its piece's mark, from an iPad: {"code", "mark", "sequence"?}.
// Only while the job's piece codes are on and set to pair. A code already paired with another mark is
// refused (409); the admin board can change it.
api.MapPost("/jobs/{job}/codes", (string job, CodeLine body, HttpContext http) =>
{
    var me = Me(http, required: true)!;
    var settings = store.CodeSettings(job);
    if (!settings.Enabled || !settings.Learn)
        return Results.Problem($"Job {job} doesn't pair new piece codes on the iPads. Add them on the admin board.", statusCode: 403);
    if (string.IsNullOrWhiteSpace(body.Code) || string.IsNullOrWhiteSpace(body.Mark) || body.Code.Trim().Length > LoadOps.MaxCodeLength)
        return Results.Problem("A code and a mark are needed.", statusCode: 400);
    var result = store.AddCodes(job, [body], "paired", me, overwrite: false);
    if (result.Conflicts.FirstOrDefault() is { } clash)
        return Results.Problem($"Code {clash.Code} is already paired with {clash.Mark}.", statusCode: 409);
    if (result.Codes.Count > 0)
        hub.Broadcast(new { type = "codes", job, codes = result.Codes.Select(CodeView) });
    var code = store.FindCode(job, body.Code);
    return Results.Json(new { added = result.Added, code = code is null ? null : CodeView(code) }, Json.Options);
});

// A mark's piece codes and which load has each (Piece lookup on the app).
api.MapGet("/jobs/{job}/marks/{mark}/codes", (string job, string mark) =>
    Results.Json(new
    {
        job,
        mark,
        codes = store.CodesOfMark(job, CodeList.CleanMark(mark)).Select(c => new { code = c.Code.Code, sequence = c.Code.Sequence, source = c.Code.Source, loadId = c.LoadId, loadNumber = c.LoadNumber }),
    }, Json.Options));

// ---- Job BOM (docs/JOB-BOM.md) -----------------------------------------------------------------

api.MapGet("/jobs/{job}/bom/info", (string job) =>
    store.BomInfo(job) is { } info ? Results.Json(new { job, info }, Json.Options) : Results.Problem($"Job {job} has no BOM.", statusCode: 404));

// The job's BOM: what it is, and one row per assembly and transmittal. 404 when the slot is empty.
api.MapGet("/jobs/{job}/bom", (string job, string? mark) =>
    store.BomInfo(job) is { } info
        ? Results.Json(new { job, info, rows = store.Bom(job, mark is null ? null : CodeList.CleanMark(mark)) }, Json.Options)
        : Results.Problem($"Job {job} has no BOM.", statusCode: 404));

api.MapGet("/activity", (string? device, string? job, string? load, string? mark, long? before, int? limit) =>
    store.History(device, job, load, mark, before, limit ?? 100));

// Admin page "Docs": the setup guide and the photo guide that shipped with this build.
api.MapGet("/docs/{name}", (string name) => Doc(name) is { } text
    ? Results.Text(text, "text/markdown; charset=utf-8")
    : Results.NotFound());

// ---- Admin code, settings and server stats (docs/SETUP.md, "Admin page") --------------------
// Everything under /api/admin needs the access key like the rest of /api, and all but the routes
// that check the code itself also need X-Terra-Admin: a token from entering the admin code, used
// from the same IP address (the iPad app and the admin page share it).

var adminOpen = api.MapGroup("/admin");
adminOpen.MapGet("/lock", (HttpContext http) => new
{
    pinSet = adminLock.PinSet,
    unlocked = adminLock.Valid(AdminToken(http), AdminLock.ClientIp(http)),
    until = adminLock.Until(AdminToken(http), AdminLock.ClientIp(http)),
    lockMinutes = (int)adminLock.Duration.TotalMinutes,
    retryAfter = adminLock.RetryAfter,
});
adminOpen.MapPost("/unlock", (PinRequest body, HttpContext http) =>
{
    if (!adminLock.PinSet)
        return Results.Problem("No admin code is set yet.", statusCode: 409);
    if (adminLock.RetryAfter is > 0 and var wait)
        return TooManyTries(wait);
    if (adminLock.Unlock(body.Pin ?? "", AdminLock.ClientIp(http)) is { } session)
        return Results.Json(new { token = session.Token, until = session.Until });
    return adminLock.RetryAfter is > 0 and var blocked ? TooManyTries(blocked) : Results.Problem("That code is wrong.", statusCode: 403, extensions: new Dictionary<string, object?> { ["wrongPin"] = true });
});
adminOpen.MapPost("/lock", (HttpContext http) =>
{
    adminLock.Lock(AdminToken(http));
    return Results.NoContent();
});

var admin = api.MapGroup("/admin").AddEndpointFilter(async (context, next) =>
    adminLock.Valid(AdminToken(context.HttpContext), AdminLock.ClientIp(context.HttpContext))
        ? await next(context)
        : Results.Problem("Locked: enter the admin code.", statusCode: 403,
            extensions: new Dictionary<string, object?> { ["locked"] = true, ["pinSet"] = adminLock.PinSet }));

admin.MapPut("/pin", (PinChange body, HttpContext http) =>
{
    try
    {
        var session = adminLock.Change(body.Pin ?? "", AdminLock.ClientIp(http));
        store.Log(Me(http) ?? AdminDevice, "admin", "Changed the admin code");
        return Results.Json(new { token = session.Token, until = session.Until });
    }
    catch (BadPinException ex)
    {
        return Results.Problem(ex.Message, statusCode: 400);
    }
});
// A new random code (shown once), in place of the current one.
admin.MapPost("/pin/generate", (HttpContext http) =>
{
    var made = adminLock.Generate(AdminLock.ClientIp(http));
    store.Log(Me(http) ?? AdminDevice, "admin", "Made a new admin code");
    return Results.Json(new { code = made.Code, token = made.Token, until = made.Until });
});

// Deletes a photo (admin code only): it is moved to the load's .deleted folder, not erased.
admin.MapDelete("/photos/{job}/{load}/{name}", (string job, string load, string name, HttpContext http) => PhotosAsync(() =>
{
    var me = Me(http) ?? AdminDevice;
    var movedTo = photos.Delete(job, load, name);
    store.PhotoDeleted(job, load, name);
    browser.Changed();
    var item = store.Log(me, "photo-delete", $"Deleted photo {name}", job, null, load);
    hub.Broadcast(new { type = "activity", items = new[] { item } });
    hub.Broadcast(new { type = "photos", job, load });
    return Task.FromResult(Results.Json(new { job, load, deleted = name, movedTo }));
}));

// Renaming and recolouring an iPad: the admin board only.
admin.MapPut("/devices/{id}", (string id, DeviceUpdate update, HttpContext http) =>
    DeviceChange(id, update, Me(http) ?? AdminDevice));

// The same iPad seen as two devices: {id} is merged into {"into": "<device id>"} (its scans, history
// and photos move there, and an app still using its id is that device from now on).
admin.MapPost("/devices/{id}/merge", async (string id, DeviceMerge body, HttpContext http) =>
    await DeviceMergeAsync(id, body.Into, Me(http) ?? AdminDevice));

admin.MapGet("/settings", () => SettingsView());
admin.MapPut("/settings", (Dictionary<string, string?> changes) =>
{
    try
    {
        var clean = settingsFile.Validate(changes);
        var changed = clean.Where(c => settingsFile.Current(c.Key) != c.Value).ToDictionary(c => c.Key, c => c.Value);
        if (changed.Count > 0)
        {
            settingsFile.Write(changed);
            var labels = changed.Keys.Select(k => SettingsFile.Editable.First(s => s.Key == k).Label);
            var item = store.Log(AdminDevice, "settings", $"Changed settings: {string.Join(", ", labels)}");
            hub.Broadcast(new { type = "activity", items = new[] { item } });
            app.Logger.LogWarning("Settings changed from the admin page: {Keys}", string.Join(", ", changed.Keys));
        }
        return Results.Json(SettingsView());
    }
    catch (BadSettingException ex)
    {
        return Results.Problem(ex.Message, statusCode: 400);
    }
});

// Whether an address answers like tekla-conversion-layer, before it is saved.
admin.MapPost("/test-conversion", async (UrlRequest body, IHttpClientFactory factory) =>
{
    var url = (body.Url ?? "").Trim().TrimEnd('/');
    if (!Uri.TryCreate(url, UriKind.Absolute, out var uri) || uri.Scheme is not ("http" or "https"))
        return Results.Problem("That isn't an http:// or https:// address.", statusCode: 400);
    return Results.Json(await ConversionHealth(factory, url));
});

// Piece codes on the admin board: which jobs have them, a job's settings, pasting a list, clearing it.
admin.MapGet("/codes", () => store.CodeJobs().Select(j => new { job = j.Job, settings = j.Settings, codes = j.Codes }));

admin.MapPut("/jobs/{job}/codes/settings", (string job, PieceCodeSettings body, HttpContext http) =>
{
    try
    {
        var saved = store.SetCodeSettings(job, body, Me(http) ?? AdminDevice);
        hub.Broadcast(new { type = "codes-settings", job, settings = saved });
        return Results.Json(saved, Json.Options);
    }
    catch (OpException ex)
    {
        return Results.Problem(ex.Message, statusCode: 400);
    }
});

// Body: {"text": an export with a header line (Barcode, Assembly, Sequence, Status, ...) or
// "code,mark[,sequence]" per line, "overwrite": true}. Overwrite moves a code already
// paired with another mark to the mark in the list.
admin.MapPost("/jobs/{job}/codes/import", (string job, CodeImport body, HttpContext http) =>
{
    var (lines, errors) = CodeList.Parse(body.Text ?? "");
    if (lines.Count > 100_000)
        return Results.Problem("At most 100,000 codes at once.", statusCode: 400);
    var result = store.AddCodes(job, lines, "import", Me(http) ?? AdminDevice, body.Overwrite);
    if (result.Codes.Count > 0)
        hub.Broadcast(new { type = "codes", job, codes = result.Codes.Select(CodeView) });
    return Results.Json(new
    {
        read = lines.Count,
        added = result.Added,
        updated = result.Updated,
        unchanged = result.Unchanged,
        conflicts = result.Conflicts.Take(50),
        conflictCount = result.Conflicts.Count,
        errors = errors.Take(50),
        errorCount = errors.Count,
        statuses = lines.Where(l => l.Status is not null).GroupBy(l => l.Status!).ToDictionary(g => g.Key, g => g.Count()),
        suggestedPattern = CodeList.SuggestPattern(lines),
        // With a BOM in the job's slot: how many of the list's marks it has (few means the list may
        // be another job's).
        bom = BomMatch(job, lines),
    }, Json.Options);
});

admin.MapDelete("/jobs/{job}/codes", (string job, HttpContext http) =>
{
    var n = store.ClearCodes(job, Me(http) ?? AdminDevice);
    hub.Broadcast(new { type = "codes-cleared", job });
    return Results.Json(new { removed = n });
});

// Writing the job's piece codes into PowerFab (PowerFabSlot.cs, docs/PIECE-CODES.md): each code goes
// into one piece's instance location. GET is the preview (reads GetAssemblies only), POST writes,
// DELETE clears what this server wrote.
async Task<(SlotPlan? Plan, int Assemblies, IResult? Error)> SlotPlanAsync(string job, IHttpClientFactory factory, CancellationToken ct)
{
    if (settings.ConversionUrl == "")
        return (null, 0, Results.Problem("This server has no CONVERSION_URL, so PowerFab can't be reached.", statusCode: 502));
    var reply = await PowerFabAsync(factory, "GetAssemblies", new JsonObject { ["JobNumber"] = job }.ToJsonString(), ct, "admin");
    if (reply.Error is not null || reply.Status >= 400)
        return (null, 0, Results.Problem(reply.Error ?? $"PowerFab answered {reply.Status} to GetAssemblies: {Trim(reply.Body, 300)}", statusCode: 502));
    List<SlotAssembly> assemblies;
    try
    {
        assemblies = PowerFabSlot.Assemblies(JsonNode.Parse(reply.Body));
    }
    catch (System.Text.Json.JsonException ex)
    {
        return (null, 0, Results.Problem($"PowerFab's assembly list couldn't be read: {ex.Message}", statusCode: 502));
    }
    if (assemblies.Count == 0)
        return (null, 0, Results.Problem($"PowerFab has no assemblies for job {job} (or this server's PowerFab user can't see the job).", statusCode: 404));
    return (PowerFabSlot.Plan(store.Codes(job), assemblies, store.PowerFabCodes(job)), assemblies.Count, null);
}

object SlotPlanView(SlotPlan plan, int assemblies) => new
{
    slot = PowerFabSlot.Name,
    command = PowerFabSlot.Command,
    assemblies,
    writeCount = plan.Write.Count,
    write = plan.Write.Take(200),
    doneCount = plan.Done.Count,
    skippedCount = plan.Skipped.Count,
    skipped = plan.Skipped.Take(200),
    maxPerRun = PowerFabSlot.MaxPerRun,
};

admin.MapGet("/jobs/{job}/codes/powerfab", async (string job, IHttpClientFactory factory, HttpContext http) =>
{
    var (plan, assemblies, error) = await SlotPlanAsync(job, factory, http.RequestAborted);
    return error ?? Results.Json(SlotPlanView(plan!, assemblies), Json.Options);
});

// Body: {"expected": writeCount from the preview}. Refused (409) when the preview is out of date.
// Writes one code at a time, at most PowerFabSlot.MaxPerRun, and stops after 3 refusals in a row.
admin.MapPost("/jobs/{job}/codes/powerfab", async (string job, SlotRun body, IHttpClientFactory factory, HttpContext http) =>
{
    var (plan, _, error) = await SlotPlanAsync(job, factory, http.RequestAborted);
    if (error is not null)
        return error;
    if (body.Expected != plan!.Write.Count)
        return Results.Problem($"The list changed since the preview ({plan.Write.Count} to write now, not {body.Expected}). Preview again.", statusCode: 409);
    var me = Me(http) ?? AdminDevice;
    var written = 0;
    var failed = new List<object>();
    var inARow = 0;
    foreach (var w in plan.Write.Take(PowerFabSlot.MaxPerRun))
    {
        var reply = await PowerFabAsync(factory, PowerFabSlot.Command, PowerFabSlot.Request(job, w.MainMark, w.Sequence, w.Instance, w.Code), CancellationToken.None, "admin");
        if (reply.Error is null && reply.Status is >= 200 and < 300)
        {
            store.PowerFabCodeWritten(job, w, me);
            written++;
            inARow = 0;
            continue;
        }
        failed.Add(new { w.Code, mark = w.MainMark, w.Sequence, w.Instance, error = reply.Error ?? Trim(reply.Body, 300) });
        if (++inARow >= 3)
            break;
    }
    var stopped = inARow >= 3;
    if (written > 0 || failed.Count > 0)
        store.PowerFabCodesActivity(job, me, "codes-powerfab",
            $"Wrote {written} piece code{(written == 1 ? "" : "s")} of job {job} into PowerFab's {PowerFabSlot.Name.ToLowerInvariant()}" + (failed.Count > 0 ? $", {failed.Count} refused" : ""));
    return Results.Json(new { written, failed, stopped, left = plan.Write.Count - written - failed.Count }, Json.Options);
});

// Undo: clears the instance location of every piece this server wrote a code into, and forgets them.
admin.MapDelete("/jobs/{job}/codes/powerfab", async (string job, IHttpClientFactory factory, HttpContext http) =>
{
    if (settings.ConversionUrl == "")
        return Results.Problem("This server has no CONVERSION_URL, so PowerFab can't be reached.", statusCode: 502);
    var me = Me(http) ?? AdminDevice;
    var cleared = 0;
    var failed = new List<object>();
    foreach (var w in store.PowerFabCodes(job))
    {
        var reply = await PowerFabAsync(factory, PowerFabSlot.Command, PowerFabSlot.Request(job, w.MainMark, w.Sequence, w.Instance, ""), CancellationToken.None, "admin");
        if (reply.Error is null && reply.Status is >= 200 and < 300)
        {
            store.PowerFabCodeCleared(job, w.Code);
            cleared++;
        }
        else
        {
            failed.Add(new { w.Code, mark = w.MainMark, w.Sequence, w.Instance, error = reply.Error ?? Trim(reply.Body, 300) });
            if (failed.Count >= 3)
                break;
        }
    }
    if (cleared > 0 || failed.Count > 0)
        store.PowerFabCodesActivity(job, me, "codes-powerfab-clear",
            $"Cleared {cleared} piece code{(cleared == 1 ? "" : "s")} of job {job} from PowerFab's {PowerFabSlot.Name.ToLowerInvariant()}" + (failed.Count > 0 ? $", {failed.Count} refused" : ""));
    return Results.Json(new { cleared, failed }, Json.Options);
});

// Piece labels for the admin board's Labels tab (Labels.cs, LabelsApi.cs, docs/LABELS.md).
// The labels' fallback source: PowerFab's assemblies for a job (cached a couple of minutes, so the
// tab's redraws don't each ask PowerFab). Empty when PowerFab can't be reached: the BOM and codes still print.
async Task<List<BomRow>> LabelRowsFromPowerFab(string job, HttpContext http)
{
    if (settings.ConversionUrl == "") return [];
    var reply = await PowerFabAsync(http.RequestServices.GetRequiredService<IHttpClientFactory>(), "GetAssemblies", new JsonObject { ["JobNumber"] = job }.ToJsonString(), http.RequestAborted, "admin");
    if (reply.Error is not null || reply.Status >= 400) return [];
    try { return PowerFabSlot.LabelRows(JsonNode.Parse(reply.Body)); }
    catch (System.Text.Json.JsonException) { return []; }
}
LabelsApi.Map(admin, store, LabelRowsFromPowerFab);

admin.MapGet("/boms", () => store.BomJobs().Select(j => new { job = j.Job, info = j.Info }));

// Puts a BOM in the job's slot: the file itself as the body (an .xlsx or a CSV), its name in
// X-File-Name. Replaces the BOM there.
admin.MapPost("/jobs/{job}/bom", async (string job, HttpContext http) =>
{
    const int max = 50 * 1024 * 1024;
    if (http.Request.ContentLength > max)
        return Results.Problem("The BOM file is over 50 MB.", statusCode: 413);
    using var buffer = new MemoryStream();
    await http.Request.Body.CopyToAsync(buffer, http.RequestAborted);
    if (buffer.Length == 0)
        return Results.Problem("No file came with the request.", statusCode: 400);
    if (buffer.Length > max)
        return Results.Problem("The BOM file is over 50 MB.", statusCode: 413);
    var name = Uri.UnescapeDataString(http.Request.Headers["X-File-Name"].FirstOrDefault() ?? "bom.xlsx");
    try
    {
        var (rows, info) = BomReader.Read(buffer.ToArray(), name);
        info = store.SaveBom(job, rows, info, Me(http) ?? AdminDevice);
        hub.Broadcast(new { type = "bom", job, uploadedAt = info.UploadedAt });
        return Results.Json(new
        {
            info,
            // The BOM's own job number ("Our job #" on its Settings sheet), when it isn't this job.
            otherJob = info.BomJob is { } j && !j.Equals(job, StringComparison.OrdinalIgnoreCase) ? j : null,
        }, Json.Options);
    }
    catch (BomException ex)
    {
        return Results.Problem(ex.Message, statusCode: 400);
    }
});

admin.MapDelete("/jobs/{job}/bom", (string job, HttpContext http) =>
{
    var removed = store.ClearBom(job, Me(http) ?? AdminDevice);
    hub.Broadcast(new { type = "bom", job, uploadedAt = (string?)null });
    return Results.Json(new { removed });
});

admin.MapGet("/photo-rules", () => RulesView());
admin.MapPut("/photo-rules", (RulesRequest body) =>
{
    try
    {
        var saved = photos.SaveRules(body.Default, body.LoadFolder, (body.Rules ?? []).Select(r => (r.Match ?? "", r.Folder ?? "")).ToList());
        var item = store.Log(AdminDevice, "settings", $"Changed the photo folder rules ({saved.Rules.Count} rule{(saved.Rules.Count == 1 ? "" : "s")})");
        hub.Broadcast(new { type = "activity", items = new[] { item } });
        return Results.Json(RulesView());
    }
    catch (PhotoRulesException ex)
    {
        return Results.Problem(ex.Message, statusCode: 400);
    }
});
// Where a job's (and load's) photos would go under the rules on screen, saved or not.
admin.MapPost("/photo-rules/test", (RulesTest body) =>
{
    try
    {
        var rules = body.Rules is null ? photos.Rules() : PhotoStore.FileRules.Parse(JsonSerializer.Serialize(new
        {
            @default = string.IsNullOrWhiteSpace(body.Default) ? null : body.Default,
            loadFolder = body.LoadFolder,
            rules = body.Rules.Select(r => new { match = r.Match, folder = r.Folder }),
        }), "The rules");
        rules.Validate();
        var (folder, rule) = photos.JobFolder(body.Job ?? "", rules);
        var load = string.IsNullOrWhiteSpace(body.Load) ? "8" : body.Load.Trim();
        return Results.Json(new { job = body.Job, folder, rule, load, loadFolder = photos.LoadFolder(body.Job ?? "", load, rules) });
    }
    catch (Exception ex) when (ex is BadNameException or PhotoRulesException)
    {
        return Results.Problem(ex.Message, statusCode: 400);
    }
});

admin.MapGet("/stats", async (IHttpClientFactory factory) =>
{
    var db = new FileInfo(settings.DatabasePath);
    var wal = new FileInfo(settings.DatabasePath + "-wal");
    string? rulesError = null;
    var ruleCount = 0;
    try
    {
        ruleCount = photos.Rules().Rules.Count;
    }
    catch (PhotoRulesException ex)
    {
        rulesError = ex.Message;
    }
    var online = hub.Online();
    return Results.Json(new
    {
        version,
        process = serverStats.Process(),
        requests = serverStats.Snapshot(),
        connections = new { ipads = online.Count, admins = hub.AdminCount, devices = store.Devices().Count },
        database = new
        {
            path = settings.DatabasePath,
            bytes = db.Exists ? db.Length : 0,
            walBytes = wal.Exists ? wal.Length : 0,
            data = store.Stats(),
        },
        disks = new[] { ("Database", (string?)settings.DataDir), ("Photos", settings.Photos.Enabled ? settings.Photos.Root : null) }
            .Select(d => new { name = d.Item1, disk = ServerStats.Disk(d.Item2) })
            .Where(d => d.disk is not null),
        conversion = await ConversionHealth(factory, settings.ConversionUrl),
        powerFab = powerFabCalls.Snapshot(),
        scans = scanTimes.Snapshot(),
        client = new { root = settings.ClientRoot, served = File.Exists(Path.Combine(settings.ClientRoot, "index.html")), version = ClientVersion() },
        photos = new { enabled = settings.Photos.Enabled, root = settings.Photos.Root, rulesPath = settings.Photos.RulesPath, rules = ruleCount, rulesError },
        accessKeySet = settings.AccessKey != "",
        restartNeeded = RestartNeeded().Count > 0,
    }, Json.Options);
});

// Updates: the iPad app (update-client.ps1) and the server itself (deploy.ps1). See Updater.cs.
admin.MapGet("/update", () => Results.Json(updater.Status(ClientVersion), Json.Options));
admin.MapPost("/update/client", (HttpContext http) =>
{
    try
    {
        updater.UpdateClient(ClientVersion);
        var item = store.Log(Me(http) ?? AdminDevice, "admin", "Started an iPad app update on the server");
        hub.Broadcast(new { type = "activity", items = new[] { item } });
        return Results.Json(updater.Status(ClientVersion), Json.Options, statusCode: 202);
    }
    catch (UpdateException ex)
    {
        return Results.Problem(ex.Message, statusCode: 409);
    }
});
admin.MapPost("/update/server", (HttpContext http) =>
{
    try
    {
        updater.UpdateServer();
        var item = store.Log(Me(http) ?? AdminDevice, "admin", "Started a server update (deploy.ps1)");
        hub.Broadcast(new { type = "activity", items = new[] { item } });
        return Results.Json(new { started = true }, statusCode: 202);
    }
    catch (UpdateException ex)
    {
        return Results.Problem(ex.Message, statusCode: 409);
    }
});

// A copy of the database to keep somewhere else.
admin.MapGet("/backup", () =>
{
    var temp = Path.Combine(Path.GetTempPath(), $"terra-backup-{Guid.NewGuid():N}.db");
    store.Backup(temp);
    app.Logger.LogInformation("Database backup downloaded from the admin page");
    var stream = new FileStream(temp, FileMode.Open, FileAccess.Read, FileShare.Read | FileShare.Delete, 81920, FileOptions.DeleteOnClose);
    return Results.File(stream, "application/vnd.sqlite3", $"terra-backup-{DateTime.Now:yyyyMMdd-HHmm}.db");
});

// Restarts the service so changed settings take effect. The process exits with an error code and
// Windows starts it again (the service's "restart after a crash", set by install-service.ps1).
admin.MapPost("/restart", (HttpContext http) =>
{
    if (!Microsoft.Extensions.Hosting.WindowsServices.WindowsServiceHelpers.IsWindowsService())
        return Results.Problem("This server isn't running as the Windows service, so nothing would start it again. Restart it by hand.", statusCode: 409);
    var item = store.Log(Me(http) ?? AdminDevice, "admin", "Restarted the server");
    hub.Broadcast(new { type = "activity", items = new[] { item } });
    app.Logger.LogWarning("Restarting: asked for on the admin page.");
    _ = Task.Run(async () =>
    {
        await Task.Delay(1500);
        Environment.Exit(1);
    });
    return Results.Json(new { restarting = true }, statusCode: 202);
});

// ---- Photos (docs/PHOTOS.md) -----------------------------------------------------------------

api.MapGet("/photos", () => new
{
    enabled = settings.Photos.Enabled,
    maxBytes = settings.Photos.MaxBytes,
    maxFiles = settings.Photos.MaxFiles,
    types = settings.Photos.Types,
});

api.MapGet("/photos/recent", (string? device, int? limit) => settings.Photos.Enabled
    ? Results.Json(store.RecentPhotos(device, limit ?? 60).Select(p => new
    {
        p.Id, p.Job, p.LoadNumber, p.FileName, p.Mark, p.DeviceId, p.DeviceName, p.Bytes, p.TakenAt, p.User,
    }))
    : PhotosDisabled());

// Every photo in the photo folders, the most recently taken first (the admin board's "Newest"
// view), a page at a time: ?limit= (1-200, default 60) and ?offset=.
api.MapGet("/photos/newest", (int? limit, int? offset, CancellationToken ct) => PhotosAsync(async () =>
{
    var all = await browser.NewestAsync(ct);
    var devices = DeviceLookup();
    var skip = Math.Max(0, offset ?? 0);
    var page = all.Skip(skip).Take(Math.Clamp(limit ?? 60, 1, 200)).Select(p =>
    {
        var who = PhotoWho(p.Meta, devices, p.Folder, p.File.Name);
        return new
        {
            job = p.Job,
            load = p.Load,
            name = p.File.Name,
            bytes = p.File.Bytes,
            modified = p.File.Modified,
            takenAt = p.TakenAt,
            mark = p.Meta?.Mark,
            by = who.By,
            user = who.User,
            byGuess = who.Guess,
            byId = p.Meta?.DeviceId,
            color = who.Color,
        };
    }).ToList();
    return Results.Json(new { total = all.Count, offset = skip, photos = page });
}));

api.MapGet("/photos/{job}/{load}", (string job, string load) => PhotosAsync(() =>
{
    var meta = store.Photos(job, load);
    var devices = DeviceLookup();
    var folder = photos.LoadFolder(job, load);
    var files = photos.List(job, load).Select(f =>
    {
        meta.TryGetValue(f.Name, out var m);
        var who = PhotoWho(m, devices, folder, f.Name);
        return new
        {
            name = f.Name,
            bytes = f.Bytes,
            modified = f.Modified,
            mark = m?.Mark,
            by = who.By,
            user = who.User,
            byGuess = who.Guess,
            byId = m?.DeviceId,
            color = who.Color,
        };
    });
    return Task.FromResult(Results.Json(new { job, load, files }));
}));

api.MapGet("/photos/{job}/{load}/{name}", (string job, string load, string name, HttpResponse response) => PhotosAsync(() =>
{
    var file = photos.Find(job, load, name);
    // A saved file is only ever treated as the type its name says, and never kept by a shared cache.
    response.Headers.XContentTypeOptions = "nosniff";
    response.Headers.CacheControl = "private, max-age=3600";
    return Task.FromResult(Results.File(file.FullName, PhotoStore.ContentType(file.Name), enableRangeProcessing: true));
}));

api.MapPost("/photos/{job}/{load}", async (string job, string load, HttpContext http, CancellationToken ct) =>
{
    if (!settings.Photos.Enabled)
        return PhotosDisabled();
    var me = Me(http, required: true)!;
    var request = http.Request;
    if (!request.HasFormContentType)
        return Results.Problem("Send the photos as multipart/form-data, each in a field named \"file\".", statusCode: 400);
    IFormCollection form;
    try
    {
        form = await request.ReadFormAsync(ct);
    }
    catch (Exception ex) when (ex is InvalidDataException or BadHttpRequestException)
    {
        return Results.Problem($"The upload is too big or broken: {ex.Message}", statusCode: 413);
    }

    var uploads = form.Files.GetFiles("file");
    if (uploads.Count == 0)
        return Results.Problem("No photos. Send each one in a multipart field named \"file\".", statusCode: 400);
    if (uploads.Count > settings.Photos.MaxFiles)
        return Results.Problem($"{uploads.Count} photos in one upload; the limit is {settings.Photos.MaxFiles} (PHOTOS_MAX_PER_UPLOAD).", statusCode: 413);
    var mark = form["mark"].ToString().Trim();
    // When the iPad took it (photos can wait on the iPad while it is offline); the upload time when
    // missing or not believable (more than 60 days back or in the future).
    var takenAt = DateTime.TryParse(form["takenAt"].ToString(), System.Globalization.CultureInfo.InvariantCulture,
        System.Globalization.DateTimeStyles.RoundtripKind, out var t) && t.ToUniversalTime() > DateTime.UtcNow.AddDays(-60) && t.ToUniversalTime() < DateTime.UtcNow.AddHours(1)
        ? t.ToLocalTime() : DateTime.Now;

    return await PhotosAsync(async () =>
    {
        // Every file is checked (and the folder worked out) before any is saved.
        photos.LoadFolder(job, load);
        if (mark != "")
            PhotoStore.CleanName(mark, "Mark");
        var types = new List<string>();
        foreach (var upload in uploads)
        {
            var head = new byte[16];
            await using (var s = upload.OpenReadStream())
                head = head[..await s.ReadAtLeastAsync(head, head.Length, throwOnEndOfStream: false, ct)];
            types.Add(photos.CheckFile(upload.Length, head, upload.FileName is { Length: > 0 } n ? $"\"{n}\"" : "A photo"));
        }

        var saved = new List<object>();
        for (var i = 0; i < uploads.Count; i++)
        {
            await using var s = uploads[i].OpenReadStream();
            var tag = new PhotoTag(me.User, me.Name, me.Id, job, load, mark == "" ? null : mark, takenAt);
            var name = await photos.SaveAsync(job, load, mark, types[i], s, ct, tag);
            store.AddPhoto(job, load, name, mark == "" ? null : mark, me, uploads[i].Length, takenAt);
            saved.Add(new { name, bytes = uploads[i].Length });
        }
        browser.Changed();
        var item = store.Log(me, "photo", $"Took {saved.Count} photo{(saved.Count == 1 ? "" : "s")} of {(mark == "" ? "the whole load" : mark)}", job, null, load, mark == "" ? null : mark);
        hub.Broadcast(new { type = "activity", items = new[] { item } });
        hub.Broadcast(new { type = "photos", job, load });
        return Results.Json(new { job, load, saved }, statusCode: 201);
    });
}).WithMetadata(new RequestSizeLimitAttribute(uploadLimit)).DisableAntiforgery();

app.Run();

// ---- Helpers ------------------------------------------------------------------------------------

bool KeyOk(string presented) => settings.AccessKey == "" || CryptographicOperations.FixedTimeEquals(
    SHA256.HashData(Encoding.UTF8.GetBytes(presented)),
    SHA256.HashData(Encoding.UTF8.GetBytes(settings.AccessKey)));

// The device making a request, from its X-Terra-Device header (made up by the app once and kept on
// the iPad). Seeing it also records when it was last seen.
Device? Me(HttpContext http, bool required = false)
{
    var id = CleanDeviceId(http.Request.Headers["X-Terra-Device"].ToString());
    if (id is null)
        return required ? throw new BadHttpRequestException("This needs the device's X-Terra-Device header.", 400) : null;
    var (device, created) = store.Touch(id, http.Connection.RemoteIpAddress?.ToString(), http.Request.Headers.UserAgent, http.Request.Headers["X-Terra-Version"]);
    if (created)
        hub.Broadcast(new { type = "devices", devices = DeviceList() });
    return device;
}

// The device id is also kept in a cookie. On an iPad, Safari and each home screen install of the app
// have their own storage, but adding the app to the home screen copies Safari's cookies into it, so a
// new install that finds this cookie (js/api.js) carries on as the same device instead of a new one.
// Set by the server (not the page) so Safari keeps it for its full life. Not a secret: the key is.
static void RememberDevice(HttpContext http, string id)
{
    if (http.Request.Cookies[DeviceCookie] == id)
        return;
    http.Response.Cookies.Append(DeviceCookie, id, new CookieOptions
    {
        Path = "/", MaxAge = TimeSpan.FromDays(3650), SameSite = SameSiteMode.Lax, HttpOnly = false,
        Secure = http.Request.IsHttps || http.Request.Headers["X-Forwarded-Proto"] == "https",
        IsEssential = true,
    });
}

// Devices by id, and by every old id merged into them (photo tags and old offline data still name those).
Dictionary<string, Device> DeviceLookup()
{
    var devices = store.Devices().ToDictionary(d => d.Id);
    foreach (var (id, olds) in store.Aliases())
        if (devices.TryGetValue(id, out var d))
            foreach (var old in olds)
                devices.TryAdd(old, d);
    return devices;
}

async Task<IResult> DeviceMergeAsync(string fromId, string? intoId, Device by)
{
    if (CleanDeviceId(intoId) is not { } into)
        return Results.Problem("Pick the device to keep (\"into\").", statusCode: 400);
    try
    {
        var kept = await store.MergeDeviceAsync(fromId, into, by);
        // An app still connected with the old id switches to the kept one (js/live.js).
        hub.Broadcast(new { type = "device-merged", from = fromId, into = kept.Id, device = kept });
        hub.Broadcast(new { type = "devices", devices = DeviceList() });
        return Results.Json(kept);
    }
    catch (OpException ex)
    {
        return Results.Problem(ex.Message, statusCode: 400);
    }
    catch (KeyNotFoundException ex)
    {
        return Results.NotFound(new { detail = ex.Message });
    }
}

// Who took a photo: from the database (the iPad's current name and fixed "User N"), else from the
// TERRA tag in the file, else from its file name (marked as a guess), else unknown (nulls).
(string? By, string? User, string? Color, bool Guess) PhotoWho(PhotoMeta? m, Dictionary<string, Device> devices, string folder, string name)
{
    if (m is not null && (m.DeviceId is not null || m.DeviceName is not null))
    {
        var device = m.DeviceId is { } id && devices.TryGetValue(id, out var d) ? d : null;
        return (device?.Name ?? m.DeviceName, device?.User ?? m.User, device?.Color, false);
    }
    if (PhotoMetadata.ReadUser(Path.Combine(folder, name)) is { } tagged)
    {
        var device = devices.Values.FirstOrDefault(d => d.User == tagged.User);
        return (tagged.Name == "" ? tagged.User : tagged.Name, tagged.User, device?.Color, false);
    }
    if (PhotoMetadata.UserFromFileName(name) is { } guess)
    {
        var device = devices.Values.FirstOrDefault(d => d.Name.Equals(guess, StringComparison.OrdinalIgnoreCase));
        return (device?.Name ?? guess, device?.User, device?.Color, true);
    }
    return (null, null, null, false);
}

static string? CleanDeviceId(string? id) =>
    id is { Length: >= 8 and <= 64 } && id.All(c => char.IsAsciiLetterOrDigit(c) || c == '-') ? id : null;

object[] DeviceList()
{
    var online = hub.Online();
    var aliases = store.Aliases();
    return store.Devices().Select(d =>
    {
        var ids = aliases.TryGetValue(d.Id, out var olds) ? olds : [];
        var since = online.Where(o => o.Key == d.Id || ids.Contains(o.Key)).Select(o => (DateTime?)o.Value).Min();
        return (object)new
        {
            d.Id, d.Number, d.User, d.Name, d.Color, d.CreatedAt, d.LastSeenAt, d.LastIp, d.UserAgent, d.AppVersion,
            aliases = ids,
            online = since is not null,
            onlineSince = since,
        };
    }).ToArray();
}

IResult DeviceChange(string id, DeviceUpdate update, Device by)
{
    try
    {
        var device = store.UpdateDevice(id, update.Name, update.Color, by);
        hub.Broadcast(new { type = "devices", devices = DeviceList() });
        return Results.Json(device);
    }
    catch (OpException ex)
    {
        return Results.Problem(ex.Message, statusCode: 400);
    }
    catch (KeyNotFoundException ex)
    {
        return Results.Problem(ex.Message, statusCode: 404);
    }
}

static async Task<JsonObject?> ReadHelloAsync(WebSocket socket, CancellationToken ct)
{
    using var timeout = CancellationTokenSource.CreateLinkedTokenSource(ct);
    timeout.CancelAfter(TimeSpan.FromSeconds(10));
    var buffer = new byte[2048];
    try
    {
        var result = await socket.ReceiveAsync(buffer, timeout.Token);
        if (result.MessageType != WebSocketMessageType.Text || !result.EndOfMessage)
            return null;
        return JsonNode.Parse(Encoding.UTF8.GetString(buffer, 0, result.Count)) as JsonObject is { } hello
            && LoadOps.Str(hello, "type") == "hello" ? hello : null;
    }
    catch (Exception ex) when (ex is OperationCanceledException or WebSocketException or JsonException)
    {
        return null;
    }
}

async Task<object> ConversionHealth(IHttpClientFactory factory, string url)
{
    if (url == "")
        return new { ok = false, error = "CONVERSION_URL is not set", ms = 0L };
    var watch = System.Diagnostics.Stopwatch.StartNew();
    try
    {
        var client = factory.CreateClient("conversion");
        using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(5));
        var health = await client.GetFromJsonAsync<JsonObject>($"{url}/health", cts.Token);
        return new { ok = true, health, ms = watch.ElapsedMilliseconds };
    }
    catch (Exception ex)
    {
        return new { ok = false, error = ex.Message, ms = watch.ElapsedMilliseconds };
    }
}

// One PowerFab command through tekla-conversion-layer, with this server's CONVERSION_KEY. Error is set
// when the bridge couldn't be reached or refused the key (both 502 for the caller).
// Reads asked for at once share one call, and a read is reused for a moment (PowerFabCalls.cs).
async Task<PowerFabReply> PowerFabAsync(IHttpClientFactory factory, string command, string json, CancellationToken ct, string? device = null) =>
    await powerFabCalls.RunAsync(command, json == "" ? "{}" : json, device, token => SendPowerFabAsync(factory, command, json, token), ct);

async Task<PowerFabReply> SendPowerFabAsync(IHttpClientFactory factory, string command, string json, CancellationToken ct)
{
    using var request = new HttpRequestMessage(HttpMethod.Post, $"{settings.ConversionUrl}/api/powerfab/{command}")
    {
        Content = new StringContent(json == "" ? "{}" : json, Encoding.UTF8, "application/json"),
    };
    request.Headers.Authorization = new("Bearer", settings.ConversionKey);
    try
    {
        using var reply = await factory.CreateClient("conversion").SendAsync(request, ct);
        var text = await reply.Content.ReadAsStringAsync(ct);
        // The conversion layer's own 401 means CONVERSION_KEY is wrong: not the iPad's fault.
        if (reply.StatusCode == System.Net.HttpStatusCode.Unauthorized)
            return new(502, "", null, "The PowerFab bridge refused this server's key (CONVERSION_KEY).");
        return new((int)reply.StatusCode, text, reply.Content.Headers.ContentType?.ToString(), null);
    }
    catch (Exception ex) when (ex is HttpRequestException or TaskCanceledException && !ct.IsCancellationRequested)
    {
        return new(502, "", null, $"Can’t reach the PowerFab bridge (tekla-conversion-layer): {ex.Message}");
    }
}

// Every ProductionControlJob in a PowerFab reply, wherever it sits (one object or a list), as the app's
// js/api.js parseJobs reads them.
static List<(string Number, string Description, string Location)> PowerFabJobs(JsonNode? reply)
{
    var jobs = new List<(string, string, string)>();
    void Walk(JsonNode? node)
    {
        if (node is JsonArray array)
            foreach (var n in array)
                Walk(n);
        else if (node is JsonObject obj)
            foreach (var (key, value) in obj)
            {
                if (key == "ProductionControlJob")
                    foreach (var job in value is JsonArray list ? list.ToArray() : [value])
                        if (job is JsonObject j && Text(j["JobNumber"]) is { Length: > 0 } number)
                            jobs.Add((number, Text(j["JobDescription"]), Text(j["JobLocation"])));
                Walk(value);
            }
    }
    Walk(reply);
    return jobs.DistinctBy(j => j.Item1, StringComparer.OrdinalIgnoreCase).ToList();
}

static string Text(JsonNode? node) => (node switch
{
    JsonValue v => v.ToString(),
    JsonObject o when o["#text"] is JsonValue t => t.ToString(),
    _ => "",
}).Trim();

static string Trim(string text, int max) => text.Length > max ? text[..max] + "…" : text;

static string? AdminToken(HttpContext http) => http.Request.Headers[AdminLock.Header].ToString() is { Length: > 0 } t ? t : null;

static IResult TooManyTries(int seconds) => Results.Problem($"Too many wrong codes. Try again in {seconds} s.", statusCode: 429,
    extensions: new Dictionary<string, object?> { ["retryAfter"] = seconds });

// Settings whose saved value differs from what the server is running with.
List<string> RestartNeeded() => SettingsFile.Editable
    .Where(s => s.Restart && (settingsFile.Current(s.Key) ?? "") != (settingsFile.Running(s.Key) ?? ""))
    .Select(s => s.Key).ToList();

object SettingsView()
{
    var pending = RestartNeeded();
    return new
    {
        file = settingsFile.Path,
        dataDir = settings.DataDir,
        canRestart = Microsoft.Extensions.Hosting.WindowsServices.WindowsServiceHelpers.IsWindowsService(),
        restartNeeded = pending,
        lockMinutes = (int)adminLock.Duration.TotalMinutes,
        photoTypes = PhotoSettings.AllTypes,
        settings = SettingsFile.Editable.Select(s =>
        {
            var value = settingsFile.Current(s.Key);
            var secret = s.Kind == "secret";
            return new
            {
                key = s.Key, group = s.Group, label = s.Label, kind = s.Kind, restart = s.Restart, help = s.Help, @default = s.Default,
                value = secret ? null : value ?? s.Default ?? "",
                set = !string.IsNullOrEmpty(value),
                pending = pending.Contains(s.Key),
            };
        }),
    };
}

object RulesView()
{
    var path = settings.Photos.RulesPath;
    try
    {
        var rules = photos.Rules();
        return new
        {
            path, exists = File.Exists(path), error = (string?)null, photosEnabled = settings.Photos.Enabled, root = settings.Photos.Root,
            @default = rules.Default, loadFolder = rules.LoadFolder,
            rules = rules.Rules.Select(r => new { match = r.Match, folder = r.Folder }),
        };
    }
    catch (PhotoRulesException ex)
    {
        return new
        {
            path, exists = File.Exists(path), error = (string?)ex.Message, photosEnabled = settings.Photos.Enabled, root = settings.Photos.Root,
            @default = (string?)null, loadFolder = "{load}", rules = Array.Empty<object>().Select(_ => new { match = "", folder = "" }),
        };
    }
}

string? ClientVersion()
{
    try
    {
        var text = File.ReadAllText(Path.Combine(settings.ClientRoot, "version.js"));
        return System.Text.RegularExpressions.Regex.Match(text, @"TERRA_VERSION\s*=\s*['""]([^'""]+)").Groups[1].Value is { Length: > 0 } v ? v : null;
    }
    catch (Exception)
    {
        return null;
    }
}

static string? Doc(string name)
{
    var resource = name.ToLowerInvariant() switch
    {
        "setup" => "docs.SETUP.md",
        "photos" => "docs.PHOTOS.md",
        "codes" => "docs.PIECE-CODES.md",
        "bom" => "docs.JOB-BOM.md",
        "speed" => "docs.SPEED.md",
        "labels" => "docs.LABELS.md",
        _ => null,
    };
    if (resource is null)
        return null;
    using var stream = typeof(Store).Assembly.GetManifestResourceStream(resource);
    return stream is null ? null : new StreamReader(stream).ReadToEnd();
}

async Task<IResult> PhotosAsync(Func<Task<IResult>> action)
{
    if (!settings.Photos.Enabled)
        return PhotosDisabled();
    try
    {
        return await action();
    }
    catch (BadNameException ex)
    {
        return Results.Problem(ex.Message, statusCode: 400);
    }
    catch (BadPhotoException ex)
    {
        return Results.Problem(ex.Message, statusCode: ex.StatusCode);
    }
    catch (FileNotFoundException ex)
    {
        return Results.Problem(ex.Message, statusCode: 404);
    }
    catch (PhotoRulesException ex)
    {
        return Results.Problem($"The server's photo settings are wrong: {ex.Message}", statusCode: 500);
    }
}

static bool Keyed(HttpContext http) => http.Items["keyed"] is true;

static IResult PhotosDisabled() =>
    Results.Problem("This server doesn't take photos (PHOTOS_ENABLED is off).", statusCode: 403);

static Microsoft.AspNetCore.StaticFiles.FileExtensionContentTypeProvider ClientContentTypes()
{
    var types = new Microsoft.AspNetCore.StaticFiles.FileExtensionContentTypeProvider();
    types.Mappings[".webmanifest"] = "application/manifest+json";
    types.Mappings[".mjs"] = "text/javascript";
    return types;
}

public partial class Program
{
    /// <summary>The admin page's changes are made as this pseudo device (it has no X-Terra-Device).</summary>
    /// <summary>The cookie that also holds this device's id (see RememberDevice).</summary>
    const string DeviceCookie = "terra_device";

    /// <summary>How long after it is first seen a device may say which iPad it is itself (POST /api/devices/claim).</summary>
    static readonly TimeSpan NewDeviceWindow = TimeSpan.FromDays(1);

    static readonly Device AdminDevice = new("admin", "Admin page", "#9a9a9a", "", "", null, null, null, 0);
}

public sealed record DeviceUpdate(string? Name, string? Color);
public sealed record DeviceMerge(string? Into);
public sealed record CodeImport(string? Text, bool Overwrite);
public sealed record SlotRun(int Expected);
public sealed record PinRequest(string? Pin);
public sealed record PinChange(string? Current, string? Pin);
public sealed record UrlRequest(string? Url);
public sealed record RuleRequest(string? Match, string? Folder);
public sealed record RulesRequest(string? Default, string? LoadFolder, List<RuleRequest>? Rules);
public sealed record RulesTest(string? Default, string? LoadFolder, List<RuleRequest>? Rules, string? Job, string? Load);
