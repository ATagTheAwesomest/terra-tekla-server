using System.Collections.Concurrent;
using System.Text.Json;

namespace TerraTeklaServer;

/// <summary>What the Labels tab asks to print: one mark (and sequence), or chosen pieces, or the whole job.
/// <c>Codes</c>: the pieces' keys (a piece's code, or "mark#sequence#n" for a piece without one).
/// <c>Positions</c>: the free positions (1-30) on the first sheet to fill, in order; empty = a new sheet.
/// <c>Style</c>: "barcode" (default) or "qr".</summary>
public sealed record LabelRequest(string? Mark, string? Seq, List<string>? Codes, List<int>? Positions, string? Style = null);

/// <summary>The positions (1-30) already used on the part-used label sheet in the printer.</summary>
public sealed record LabelSheetState(List<int> Used);

// Routes under /api/admin (admin code required) for the Labels tab. See docs/LABELS.md.
public static class LabelsApi
{
    const string SheetKey = "labels.sheet";

    /// <summary>"qr" is the QR style; anything else the barcode one.</summary>
    public static LabelStyle Style(string? style) =>
        string.Equals(style?.Trim(), "qr", StringComparison.OrdinalIgnoreCase) ? LabelStyle.Qr : LabelStyle.Barcode;

    // PowerFab's assemblies per job, kept a couple of minutes so the tab's redraws don't each ask PowerFab.
    static readonly ConcurrentDictionary<string, (DateTime At, List<BomRow> Rows)> powerFabCache = new(StringComparer.OrdinalIgnoreCase);
    static readonly TimeSpan powerFabTtl = TimeSpan.FromMinutes(2);

    /// <summary>
    /// The rows labels are made from: the job's BOM, then PowerFab's assemblies for any mark the BOM
    /// doesn't list, so an assembly on the job always prints (with what PowerFab gives: its quantity).
    /// </summary>
    static async Task<List<BomRow>> Rows(Store store, string job, Func<string, HttpContext, Task<List<BomRow>>> powerFab, HttpContext http)
    {
        var bom = store.Bom(job);
        List<BomRow> pf;
        if (powerFabCache.TryGetValue(job, out var hit) && DateTime.UtcNow - hit.At < powerFabTtl)
            pf = hit.Rows;
        else
        {
            try { pf = await powerFab(job, http); }
            catch (Exception ex) when (ex is HttpRequestException or TaskCanceledException or InvalidOperationException) { pf = []; }
            if (pf.Count > 0) powerFabCache[job] = (DateTime.UtcNow, pf);
        }
        var listed = new HashSet<(string, string)>(bom.Select(r => (CodeList.CleanMark(r.Mark).ToUpperInvariant(), r.Sequence?.Trim() ?? "")));
        return [.. bom, .. pf.Where(r => listed.Add((CodeList.CleanMark(r.Mark).ToUpperInvariant(), r.Sequence?.Trim() ?? "")))];
    }

    public static void Map(RouteGroupBuilder admin, Store store, Func<string, HttpContext, Task<List<BomRow>>> powerFab)
    {
        // The jobs that can print labels: those with piece codes, or with a BOM (QR style from its quantities).
        admin.MapGet("/labels/jobs", () =>
        {
            var codes = store.CodeJobs().Where(j => j.Codes > 0).ToDictionary(j => j.Job, j => j.Codes, StringComparer.OrdinalIgnoreCase);
            var boms = store.BomJobs().Select(b => b.Job).ToHashSet(StringComparer.OrdinalIgnoreCase);
            return Results.Json(codes.Keys.Union(boms, StringComparer.OrdinalIgnoreCase).Order(NumericOrder.Instance)
                .Select(j => new { job = j, codes = codes.GetValueOrDefault(j), bom = boms.Contains(j) }), Json.Options);
        });

        // The job's marks with how many pieces (codes) each has, for the picker.
        admin.MapGet("/jobs/{job}/labels/marks", async (string job, HttpContext http) =>
        {
            var codes = store.Codes(job);
            var labels = Labels.For(job, codes, await Rows(store, job, powerFab, http));
            var rows = labels
                .GroupBy(l => (l.Mark, Seq: l.Sequence))
                .Select(g => new { mark = g.Key.Mark, sequence = g.Key.Seq, count = g.Count() });
            return Results.Json(new
            {
                job,
                marks = rows,
                total = labels.Count,
                // No codes: the pieces come from the BOM, which only the QR style can print.
                codes = codes.Count,
                missingWeight = labels.Count(l => l.Weight is null),
                missingDescription = labels.Count(l => string.IsNullOrWhiteSpace(l.Description)),
            }, Json.Options);
        });

        // The labels a pick would print (one mark, or chosen codes), to show and tick before printing.
        admin.MapGet("/jobs/{job}/labels", async (string job, string? mark, string? seq, HttpContext http) =>
            Results.Json(Labels.For(job, store.Codes(job), await Rows(store, job, powerFab, http), mark, seq).Select(View), Json.Options));

        // One label drawn as it prints, for the tab's preview: the given code, or the job's first.
        admin.MapGet("/jobs/{job}/labels/preview", async (string job, string? code, string? style, HttpContext http) =>
        {
            var all = Labels.For(job, store.Codes(job), await Rows(store, job, powerFab, http), only: string.IsNullOrWhiteSpace(code) ? null : [code]);
            return all.Count == 0
                ? Results.Problem(string.IsNullOrWhiteSpace(code) ? $"Job {job} has no piece codes or BOM quantities." : $"Not on job {job}'s code list: {code}.", statusCode: 404)
                : Results.Content(Labels.Preview(all[0], Style(style)), "text/html; charset=utf-8");
        });

        // The printable page. Codes not on the job's list are left out (the tab names them); everything
        // else still prints. A piece with no code of its own prints as an assembly-number label.
        admin.MapPost("/jobs/{job}/labels/sheet", async (string job, LabelRequest body, HttpContext http) =>
        {
            var positions = body.Positions ?? [];
            if (positions.Any(p => p is < 1 or > Labels.PerSheet))
                return Results.Problem($"A label position is 1 to {Labels.PerSheet}.", statusCode: 400);
            var codes = store.Codes(job);
            var bom = await Rows(store, job, powerFab, http);
            var style = Style(body.Style);
            List<string>? only = null;
            if (body.Codes is { Count: > 0 })
                only = body.Codes.Select(c => c.Trim()).Where(c => c != "").Distinct(StringComparer.OrdinalIgnoreCase).ToList();
            var mark = string.IsNullOrWhiteSpace(body.Mark) ? null : body.Mark;
            var seq = mark is null ? null : body.Seq;
            var labels = Labels.For(job, codes, bom, mark, seq, only);
            if (labels.Count == 0)
                return Results.Problem("Nothing to print: this job has no piece codes (or BOM quantities) for that pick. Add them on the job's page.", statusCode: 404);
            var title = $"Labels {job}" + (mark is null ? "" : $" {CodeList.CleanMark(mark)}") + (only is null ? "" : $" ({labels.Count})");
            return Results.Content(Labels.Sheet(job, labels, positions, title, style), "text/html; charset=utf-8");
        });

        // The part-used sheet, remembered between prints (and between PCs).
        admin.MapGet("/labels/sheet-state", () => Results.Json(ReadState(store), Json.Options));

        admin.MapPut("/labels/sheet-state", (LabelSheetState body) =>
        {
            var used = (body.Used ?? []).Where(p => p is >= 1 and <= Labels.PerSheet).Distinct().Order().ToList();
            // A full sheet is used up: the next print starts on a new one.
            if (used.Count == Labels.PerSheet) used = [];
            store.SetMeta(SheetKey, used.Count == 0 ? null : JsonSerializer.Serialize(used));
            return Results.Json(new LabelSheetState(used), Json.Options);
        });
    }

    static LabelSheetState ReadState(Store store)
    {
        try
        {
            return new LabelSheetState(store.Meta(SheetKey) is { } json ? JsonSerializer.Deserialize<List<int>>(json) ?? [] : []);
        }
        catch (JsonException)
        {
            return new LabelSheetState([]);
        }
    }

    static object View(PieceLabel l) => new { key = l.Key, length = l.Length, code = l.Code, mark = l.Mark, sequence = l.Sequence, index = l.Index, of = l.Of, description = l.Description, weight = l.Weight };
}
