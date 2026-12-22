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

    public static void Map(RouteGroupBuilder admin, Store store)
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
        admin.MapGet("/jobs/{job}/labels/marks", (string job) =>
        {
            var codes = store.Codes(job);
            var labels = Labels.For(job, codes, store.Bom(job));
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
        admin.MapGet("/jobs/{job}/labels", (string job, string? mark, string? seq) =>
            Results.Json(Labels.For(job, store.Codes(job), store.Bom(job), mark, seq).Select(View), Json.Options));

        // One label drawn as it prints, for the tab's preview: the given code, or the job's first.
        admin.MapGet("/jobs/{job}/labels/preview", (string job, string? code, string? style) =>
        {
            var all = Labels.For(job, store.Codes(job), store.Bom(job), only: string.IsNullOrWhiteSpace(code) ? null : [code]);
            return all.Count == 0
                ? Results.Problem(string.IsNullOrWhiteSpace(code) ? $"Job {job} has no piece codes or BOM quantities." : $"Not on job {job}'s code list: {code}.", statusCode: 404)
                : Style(style) == LabelStyle.Barcode && all[0].Code == ""
                    ? Results.Problem(BarcodeNeedsCodes(job), statusCode: 400)
                    : Results.Content(Labels.Preview(all[0], Style(style)), "text/html; charset=utf-8");
        });

        // The printable page. Codes not on the job's list are refused by name, so a typo shows.
        admin.MapPost("/jobs/{job}/labels/sheet", (string job, LabelRequest body) =>
        {
            var positions = body.Positions ?? [];
            if (positions.Any(p => p is < 1 or > Labels.PerSheet))
                return Results.Problem($"A label position is 1 to {Labels.PerSheet}.", statusCode: 400);
            var codes = store.Codes(job);
            var bom = store.Bom(job);
            var style = Style(body.Style);
            List<string>? only = null;
            if (body.Codes is { Count: > 0 })
            {
                only = body.Codes.Select(c => c.Trim()).Where(c => c != "").Distinct(StringComparer.OrdinalIgnoreCase).ToList();
                var known = new HashSet<string>(Labels.For(job, codes, bom).Select(l => l.Key), StringComparer.OrdinalIgnoreCase);
                var unknown = only.Where(c => !known.Contains(c)).ToList();
                if (unknown.Count > 0)
                    return Results.Problem($"Not on job {job}'s code list: {string.Join(", ", unknown.Take(10))}{(unknown.Count > 10 ? $" and {unknown.Count - 10} more" : "")}.", statusCode: 400);
            }
            var mark = string.IsNullOrWhiteSpace(body.Mark) ? null : body.Mark;
            var seq = mark is null ? null : body.Seq;
            var labels = Labels.For(job, codes, bom, mark, seq, only);
            if (labels.Count == 0)
                return Results.Problem("Nothing to print: this job has no piece codes (or BOM quantities) for that pick. Add them on the job's page.", statusCode: 404);
            if (style == LabelStyle.Barcode && labels.Any(l => l.Code == ""))
                return Results.Problem(BarcodeNeedsCodes(job), statusCode: 400);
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

    static string BarcodeNeedsCodes(string job) =>
        $"Job {job} has no piece codes, so only QR labels (assembly number) can print. Add codes on the job's page for barcode labels.";

    static object View(PieceLabel l) => new { key = l.Key, length = l.Length, code = l.Code, mark = l.Mark, sequence = l.Sequence, index = l.Index, of = l.Of, description = l.Description, weight = l.Weight };
}
