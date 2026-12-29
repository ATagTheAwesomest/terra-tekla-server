using System.Globalization;
using System.Net;
using System.Text;
using QRCoder;

namespace TerraTeklaServer;

// Piece labels on the Avery 5160 sheet (3 x 10, 2-5/8 in x 1 in), made by the server so the admin
// board's Labels tab can print them without PowerFab. Two styles (LabelStyle):
// - Barcode: a Code 128 barcode of the piece's own code at the top with the value under it, then the
//   mark and sequence, the description, and "Qty n of N", the weight and the job.
// - QR: a QR code of the assembly number (mark) on the left, the mark, sequence, piece n of N,
//   description, length, weight and job on the right, all in bold with a thin rule between the
//   rows. Needs no piece codes: a job without them takes its pieces from the BOM (Asm Qty of each
//   mark and sequence).
// The sheet is positioned in inches, so it prints at 100 % on the label stock. See docs/LABELS.md.

/// <summary>Which label to print: the piece's own code as a Code 128 barcode, or the assembly number as a QR code.</summary>
public enum LabelStyle { Barcode, Qr }

/// <summary>
/// What one label prints. <c>Index</c> of <c>Of</c>: this piece among the pieces of its mark and sequence.
/// <c>Code</c> is "" for a piece that has no code of its own (taken from the BOM).
/// </summary>
public sealed record PieceLabel(string Code, string Mark, string Sequence, int Index, int Of, string? Description, double? Weight, string Job, string? Length = null)
{
    /// <summary>Names this piece in a pick: its code, or "mark#sequence#n" for a piece without one.</summary>
    public string Key => Code != "" ? Code : $"{Mark}#{Sequence}#{Index}";
}

public static class Labels
{
    // Code 128 bar and space widths for values 0-105 (START B is 104), the checksum is the weighted
    // sum mod 103, and STOP is 106. Taken from the standard's table.
    static readonly string[] Patterns = ["212222", "222122", "222221", "121223", "121322", "131222", "122213", "122312", "132212", "221213", "221312", "231212", "112232", "122132", "122231", "113222", "123122", "123221", "223211", "221132", "221231", "213212", "223112", "312131", "311222", "321122", "321221", "312212", "322112", "322211", "212123", "212321", "232121", "111323", "131123", "131321", "112313", "132113", "132311", "211313", "231113", "231311", "112133", "112331", "132131", "113123", "113321", "133121", "313121", "211331", "231131", "213113", "213311", "213131", "311123", "311321", "331121", "312113", "312311", "332111", "314111", "221411", "431111", "111224", "111422", "121124", "121421", "141122", "141221", "112214", "112412", "122114", "122411", "142112", "142211", "241211", "221114", "413111", "241112", "134111", "111242", "121142", "121241", "114212", "124112", "124211", "411212", "421112", "421211", "212141", "214121", "412121", "111143", "111341", "131141", "114113", "114311", "411113", "411311", "113141", "114131", "311141", "411131", "211412", "211214", "211232"];
    const string Stop = "2331112";
    const int StartB = 104;

    public const int PerSheet = 30;

    /// <summary>
    /// Labels for a job's codes, optionally one mark (and one sequence), or only the codes in
    /// <paramref name="only"/> (reprinting torn labels). Ordered by mark, then sequence, then code.
    /// Index/Of count all the pieces of that mark and sequence, so a reprint still says "3 of 12".
    /// A piece without a description or weight of its own takes them from the job's BOM, if any.
    /// </summary>
    public static List<PieceLabel> For(string job, IEnumerable<PieceCode> codes, IReadOnlyList<BomRow>? bom = null,
        string? mark = null, string? sequence = null, IReadOnlyCollection<string>? only = null)
    {
        var wanted = only is null ? null : new HashSet<string>(only.Select(c => c.Trim()), StringComparer.OrdinalIgnoreCase);
        var byMark = (bom ?? []).GroupBy(r => CodeList.CleanMark(r.Mark), StringComparer.OrdinalIgnoreCase)
            .ToDictionary(g => g.Key, g => g.ToList(), StringComparer.OrdinalIgnoreCase);
        var list = codes as IReadOnlyCollection<PieceCode> ?? codes.ToList();
        // No piece codes: one piece per Asm Qty of each mark and sequence in the BOM, without codes.
        // With some codes: a mark and sequence the BOM lists but no code covers still gets its pieces
        // (without codes), so it shows in the picker. Only the QR style can print those.
        var bomPieces = FromBom(bom ?? []);
        if (list.Count == 0)
            list = bomPieces;
        else
        {
            var coded = list.Select(c => (Mark: CodeList.CleanMark(c.Mark), Seq: c.Sequence?.Trim() ?? ""))
                .ToHashSet(new MarkSeqComparer());
            list = [.. list, .. bomPieces.Where(p => !coded.Contains((p.Mark, p.Sequence?.Trim() ?? "")))];
        }
        var groups = list
            .GroupBy(c => (Mark: CodeList.CleanMark(c.Mark), Seq: c.Sequence?.Trim() ?? ""))
            .OrderBy(g => g.Key.Mark, NumericOrder.Instance)
            .ThenBy(g => g.Key.Seq, NumericOrder.Instance);
        // A typed count above a mark's known pieces asks for more labels: "mark#seq#n" keys past the
        // last piece make the extra ones (codeless, with the mark's own description and weight).
        var asked = wanted is null ? null : MaxAskedPerGroup(wanted);
        var labels = new List<PieceLabel>();
        foreach (var g in groups)
        {
            if (mark is not null && !g.Key.Mark.Equals(CodeList.CleanMark(mark), StringComparison.OrdinalIgnoreCase)) continue;
            if (sequence is not null && g.Key.Seq != sequence.Trim()) continue;
            var fromBom = byMark.TryGetValue(g.Key.Mark, out var rows)
                ? rows.FirstOrDefault(r => (r.Sequence?.Trim() ?? "") == g.Key.Seq) ?? rows[0]
                : null;
            var members = g.OrderBy(c => c.Code, NumericOrder.Instance).ToList();
            var total = members.Count;
            if (asked is not null && asked.TryGetValue((g.Key.Mark.ToUpperInvariant(), g.Key.Seq), out var most))
                total = Math.Max(total, most);
            for (var i = 0; i < total; i++)
            {
                var c = i < members.Count ? members[i] : null;
                var label = new PieceLabel(c?.Code ?? "", g.Key.Mark, g.Key.Seq, i + 1, total,
                    c?.Description ?? fromBom?.Description, c?.Weight ?? fromBom?.Weight, job, Blank(fromBom?.Length));
                if (wanted is not null && !wanted.Contains(label.Key)) continue;
                labels.Add(label);
            }
        }
        return labels;
    }

    // The most pieces asked for, per mark and sequence, from "mark#seq#n" keys (capped at 10,000).
    static Dictionary<(string, string), int> MaxAskedPerGroup(IEnumerable<string> keys)
    {
        var most = new Dictionary<(string, string), int>();
        foreach (var k in keys)
        {
            var parts = k.Split('#');
            if (parts.Length != 3 || !int.TryParse(parts[2], out var n) || n < 1) continue;
            var key = (CodeList.CleanMark(parts[0]).ToUpperInvariant(), parts[1].Trim());
            if (n > most.GetValueOrDefault(key)) most[key] = Math.Min(n, 10_000);
        }
        return most;
    }

    /// <summary>
    /// The pieces a BOM lists, as codeless entries: Asm Qty of each mark and sequence (the last row
    /// that gives one, so a revision's quantity wins; a listed mark with none gets 1). At most 10,000
    /// pieces to one mark and sequence.
    /// </summary>
    static List<PieceCode> FromBom(IReadOnlyList<BomRow> bom)
    {
        var qty = new Dictionary<(string, string), (BomRow Row, int Qty)>();
        foreach (var r in bom)
        {
            if (CodeList.CleanMark(r.Mark) == "") continue;
            var key = (CodeList.CleanMark(r.Mark).ToUpperInvariant(), r.Sequence?.Trim() ?? "");
            if (r.Qty is > 0) qty[key] = (r, Math.Min(r.Qty.Value, 10_000));
            // A listed assembly with no quantity still prints: one piece, until the BOM says more.
            else qty.TryAdd(key, (r, 1));
        }
        var pieces = new List<PieceCode>();
        foreach (var (row, n) in qty.Values)
            for (var i = 0; i < n; i++)
                pieces.Add(new PieceCode(0, "", CodeList.CleanMark(row.Mark), row.Sequence?.Trim(), "bom", "", null));
        return pieces;
    }

    sealed class MarkSeqComparer : IEqualityComparer<(string Mark, string Seq)>
    {
        public bool Equals((string Mark, string Seq) a, (string Mark, string Seq) b) =>
            string.Equals(a.Mark, b.Mark, StringComparison.OrdinalIgnoreCase) && a.Seq == b.Seq;

        public int GetHashCode((string Mark, string Seq) k) => StringComparer.OrdinalIgnoreCase.GetHashCode(k.Mark) ^ k.Seq.GetHashCode();
    }

    static string? Blank(string? s) => string.IsNullOrWhiteSpace(s) ? null : s.Trim();

    /// <summary>The module widths of a Code 128 (set B) symbol for <paramref name="text"/>, bars first.</summary>
    public static List<int> Modules(string text)
    {
        var values = new List<int> { StartB };
        foreach (var ch in text)
            values.Add(ch is >= ' ' and <= '~' ? ch - 32 : '?' - 32);
        var sum = StartB;
        for (var i = 1; i < values.Count; i++) sum += i * values[i];
        values.Add(sum % 103);
        var widths = new List<int>();
        foreach (var v in values)
            foreach (var d in Patterns[v]) widths.Add(d - '0');
        foreach (var d in Stop) widths.Add(d - '0');
        return widths;
    }

    /// <summary>An inline SVG of the barcode's bars (the value is printed as text under it).</summary>
    public static string BarcodeSvg(string text)
    {
        var widths = Modules(text);
        var sb = new StringBuilder();
        sb.Append($"<svg class=\"bars\" viewBox=\"0 0 {widths.Sum()} 10\" preserveAspectRatio=\"none\" shape-rendering=\"crispEdges\" role=\"img\" aria-label=\"{Esc(text)}\">");
        var x = 0;
        for (var i = 0; i < widths.Count; i++)
        {
            if (i % 2 == 0) sb.Append($"<rect x=\"{x}\" y=\"0\" width=\"{widths[i]}\" height=\"10\"/>");
            x += widths[i];
        }
        sb.Append("</svg>");
        return sb.ToString();
    }

    /// <summary>
    /// An inline SVG of a QR code of <paramref name="text"/> (error correction M, so a scuffed label
    /// still reads), with a 2-module quiet zone; the label's own margin adds to it.
    /// </summary>
    public static string QrSvg(string text)
    {
        using var data = new QRCodeGenerator().CreateQrCode(text, QRCodeGenerator.ECCLevel.M);
        // QRCoder's matrix has a 4-module quiet zone on each side; draw 2.
        const int border = 4, quiet = 2;
        var size = data.ModuleMatrix.Count - 2 * border;
        var sb = new StringBuilder();
        sb.Append($"<svg class=\"qr\" viewBox=\"0 0 {size + 2 * quiet} {size + 2 * quiet}\" shape-rendering=\"crispEdges\" role=\"img\" aria-label=\"{Esc(text)}\"><path d=\"");
        for (var y = 0; y < size; y++)
        {
            var row = data.ModuleMatrix[y + border];
            for (var x = 0; x < size; x++)
            {
                if (!row[x + border]) continue;
                var run = 1;
                while (x + run < size && row[x + run + border]) run++;
                sb.Append($"M{x + quiet} {y + quiet}h{run}v1h-{run}z");
                x += run - 1;
            }
        }
        sb.Append("\"/></svg>");
        return sb.ToString();
    }

    /// <summary>
    /// Where each label goes: sheet number (0-based) and position (1-30, row by row). The first
    /// sheet uses only <paramref name="first"/> (positions still free on a part-used sheet, in the
    /// order to fill them; null or empty = the whole sheet); later sheets are whole new ones.
    /// </summary>
    public static List<(int Sheet, int Position)> Place(int count, IReadOnlyList<int>? first)
    {
        var start = first is { Count: > 0 }
            ? first.Where(p => p is >= 1 and <= PerSheet).Distinct().Order().ToList()
            : Enumerable.Range(1, PerSheet).ToList();
        var spots = new List<(int, int)>();
        var sheet = 0;
        var queue = new Queue<int>(start);
        while (spots.Count < count)
        {
            if (queue.Count == 0)
            {
                sheet++;
                queue = new Queue<int>(Enumerable.Range(1, PerSheet));
            }
            spots.Add((sheet, queue.Dequeue()));
        }
        return spots;
    }

    /// <summary>The printable page: one letter-size sheet per <c>section</c>, the labels where <see cref="Place"/> puts them.</summary>
    public static string Sheet(string job, IReadOnlyList<PieceLabel> labels, IReadOnlyList<int>? first, string title, LabelStyle style = LabelStyle.Barcode)
    {
        var spots = Place(labels.Count, first);
        var sheets = spots.Count == 0 ? 0 : spots[^1].Sheet + 1;
        var sb = new StringBuilder();
        sb.Append("<!doctype html><html lang=\"en\"><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width,initial-scale=1\">");
        sb.Append($"<title>{Esc(title)}</title><style>{Css}</style></head><body>");
        sb.Append($"<p class=\"noprint bar\"><b>{labels.Count} label{(labels.Count == 1 ? "" : "s")}</b> for job {Esc(job)} on {sheets} Avery 5160 sheet{(sheets == 1 ? "" : "s")}. "
            + "Print at <b>100 %</b> (Scale: Actual size / Default, not Fit to page), Margins: None. "
            + "<button type=\"button\" onclick=\"print()\">Print</button></p>");
        for (var s = 0; s < sheets; s++)
        {
            sb.Append("<section class=\"sheet\">");
            for (var i = 0; i < labels.Count; i++)
            {
                if (spots[i].Sheet != s) continue;
                var l = labels[i];
                var slot = spots[i].Position - 1;
                var col = slot % 3;
                var row = slot / 3;
                var one = StyleOf(l, style);
                sb.Append($"<div class=\"lab {StyleClass(one)}\" data-pos=\"{slot + 1}\" style=\"left:{Inch(0.1875 + col * 2.75)};top:{Inch(0.5 + row * 1.0)}\">");
                sb.Append(LabelBody(l, one));
                sb.Append("</div>");
            }
            sb.Append("</section>");
        }
        sb.Append($"<script>{FitScript}</script></body></html>");
        return sb.ToString();
    }

    /// <summary>
    /// The style one label prints in. Barcode style needs a code: a piece without one (a BOM-only
    /// assembly) prints as its assembly-number label instead, so a mixed pick still prints in full.
    /// </summary>
    public static LabelStyle StyleOf(PieceLabel l, LabelStyle style) =>
        style == LabelStyle.Barcode && l.Code == "" ? LabelStyle.Qr : style;

    static string StyleClass(LabelStyle style) => style == LabelStyle.Qr ? "qrl" : "bcl";

    // A missing weight prints blank (never a placeholder, never a refusal).
    static string Weight(PieceLabel l) => l.Weight is { } w ? $"{Math.Round(w).ToString("#,0", CultureInfo.InvariantCulture)} lbs" : "";

    // What is inside one label (the same on the sheet and in the preview).
    static string LabelBody(PieceLabel l, LabelStyle style)
    {
        var weight = Weight(l);
        if (style == LabelStyle.Qr)
        {
            var seq = l.Sequence == "" ? "—" : l.Sequence;
            return QrSvg(l.Mark)
                + "<div class=\"info\">"
                + $"<div class=\"mk fit\"><b>{Esc(l.Mark)}</b></div>"
                + $"<div class=\"row fit\"><span>SEQ {Esc(seq)}</span><span>PC {l.Index} of {l.Of}</span></div>"
                + $"<div class=\"desc fit\"><span>{Esc(l.Description ?? "")}</span></div>"
                + $"<div class=\"row fit\"><span>{(l.Length is null ? "" : $"L {Esc(l.Length)}")}</span><span>{weight}</span></div>"
                + $"<div class=\"job fit\"><span>JOB {Esc(l.Job)}</span></div>"
                + "</div>";
        }
        return BarcodeSvg(l.Code)
            + $"<div class=\"val fit\"><span>{Esc(l.Code)}</span></div>"
            + $"<div class=\"mk fit\"><b>{Esc(l.Mark)}</b><span>SEQ {Esc(l.Sequence == "" ? "—" : l.Sequence)}</span></div>"
            + $"<div class=\"desc fit\"><span>{Esc(l.Description ?? "")}</span></div>"
            + $"<div class=\"foot fit\"><span>QTY {l.Index} of {l.Of}</span><span>{weight}</span><span>JOB {Esc(l.Job)}</span></div>";
    }

    /// <summary>
    /// One label drawn exactly as it prints (same HTML, CSS and auto-fit), blown up to fill the
    /// width of the frame it's shown in. For the Labels tab's preview.
    /// </summary>
    public static string Preview(PieceLabel l, LabelStyle style = LabelStyle.Barcode)
    {
        var sb = new StringBuilder();
        sb.Append("<!doctype html><html lang=\"en\"><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width,initial-scale=1\">");
        sb.Append($"<title>{Esc(l.Key)}</title><style>{Css}{PreviewCss}</style></head><body>");
        var one = StyleOf(l, style);
        sb.Append($"<div class=\"zoom\"><div class=\"lab {StyleClass(one)}\">{LabelBody(l, one)}</div></div>");
        sb.Append($"<script>{FitScript}{PreviewScript}</script></body></html>");
        return sb.ToString();
    }

    const string PreviewCss = """
        html, body { background: transparent; }
        html { overflow: hidden; }
        .zoom { transform-origin: 0 0; width: 2.625in; }
        .lab { position: relative; outline: none !important; background: #fff; border-radius: 0.06in; box-shadow: 0 0 0 1px #bbb; }
        """;

    // Scales the label (a transform, so the auto-fit's measurements stay those of the real size).
    const string PreviewScript = """
        (function () {
          function zoom() {
            var z = document.querySelector('.zoom');
            z.style.transform = 'scale(' + (document.documentElement.clientWidth - 2) / z.offsetWidth + ')';
          }
          addEventListener('resize', zoom);
          zoom();
        })();
        """;

    // Each label is 2.625 x 1 in. The barcode (2.2 in wide, which leaves the quiet zone each side)
    // sits at the top; below it, four rows fill the rest of the label to the bottom edge: the code,
    // the mark and sequence, the description, and qty / weight / job. Each row has a fixed height,
    // the code row the tallest of the text rows so the code reads at arm's length,
    // and FitScript gives its text the biggest size that fits that height and the label's width,
    // so short values print big and a long description shrinks instead of running off the label.
    // The CSS sizes are what prints if the script doesn't run.
    const string Css = """
        @page { size: letter; margin: 0; }
        * { box-sizing: border-box; }
        html, body { margin: 0; background: #fff; color: #000; font-family: Arial, Helvetica, sans-serif; }
        .bar { margin: 8px 12px; font-size: 14px; line-height: 1.5; }
        .bar button { font: inherit; font-weight: 700; margin-left: 8px; padding: 4px 16px; }
        .sheet { position: relative; width: 8.5in; height: 11in; page-break-after: always; break-after: page; overflow: hidden; }
        .sheet:last-of-type { page-break-after: auto; break-after: auto; }
        @media screen { .sheet { outline: 1px solid #ccc; margin: 0 auto 12px; } .lab { outline: 1px dashed #ddd; } }
        .lab { position: absolute; width: 2.625in; height: 1in; padding: 0.04in 0.08in 0.02in; overflow: hidden; display: flex; flex-direction: column; }
        .bars { display: block; flex: none; width: 2.2in; height: 0.27in; margin: 0 auto; }
        .bars rect { fill: #000; }
        .fit { flex: none; display: flex; align-items: center; white-space: nowrap; overflow: hidden; font-weight: 700; line-height: 1; }
        .fit > * { flex: none; }
        .val { height: 0.21in; justify-content: center; font-size: 14pt; font-weight: 900; letter-spacing: 0.05em; }
        .mk { height: 0.20in; justify-content: space-between; gap: 0.08in; font-size: 16pt; }
        .mk b { font-weight: 900; }
        .mk span { font-size: 0.78em; }
        .desc { height: 0.12in; font-size: 7.5pt; }
        .qrl { flex-direction: row; align-items: center; gap: 0.06in; padding: 0.05in 0.1in 0.05in 0.06in; }
        .qr { display: block; flex: none; width: 0.9in; height: 0.9in; }
        .qr path { fill: #000; }
        .info { flex: 1 1 auto; min-width: 0; height: 0.9in; display: flex; flex-direction: column; justify-content: space-between; border-left: 0.012in solid #000; padding-left: 0.07in; }
        .qrl .fit { font-weight: 900; }
        .qrl .mk { height: 0.27in; font-size: 18pt; }
        .qrl .row { height: 0.15in; justify-content: space-between; gap: 0.08in; font-size: 9pt; }
        .qrl .desc { height: 0.12in; font-size: 7.5pt; }
        .qrl .job { height: 0.12in; font-size: 7.5pt; }
        .qrl .info > div + div { border-top: 0.01in solid #000; padding-top: 0.01in; }
        .foot { height: 0.13in; justify-content: space-between; gap: 0.08in; font-size: 8.5pt; }
        @media print { .noprint { display: none; } }
        """;

    // Sizes each row's text to fill its row: starts at the row's height and steps down until the
    // text fits the width too (a 5 pt floor, then the description is cut with "…").
    const string FitScript = """
        (function () {
          function fit() {
            document.querySelectorAll('.fit').forEach(function (el) {
              var size = el.clientHeight * 0.92;
              el.style.fontSize = size + 'px';
              while (el.scrollWidth > el.clientWidth + 0.5 && size > 6.7) {
                size -= 0.25;
                el.style.fontSize = size + 'px';
              }
              if (el.scrollWidth > el.clientWidth + 0.5 && el.classList.contains('desc')) {
                var s = el.firstElementChild;
                s.style.cssText = 'flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis';
              }
            });
          }
          if (document.fonts && document.fonts.ready) document.fonts.ready.then(fit); else fit();
          fit();
        })();
        """;

    static string Inch(double v) => v.ToString("0.0000", CultureInfo.InvariantCulture) + "in";

    static string Esc(string? s) => WebUtility.HtmlEncode(s ?? "");
}
