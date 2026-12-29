using System.Net;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Text.Json.Nodes;
using Microsoft.AspNetCore.Mvc.Testing;

namespace TerraTeklaServer.Tests;

/// <summary>Piece labels (docs/LABELS.md): the barcode, what each label says, where it goes on the sheet, and the routes.</summary>
public sealed class LabelTests : IDisposable
{
    const string Key = "test-key-0123456789";
    readonly string dataDir = Path.Combine(Path.GetTempPath(), $"terra-labels-{Guid.NewGuid():N}");
    readonly WebApplicationFactory<Program> factory;

    public LabelTests()
    {
        factory = new WebApplicationFactory<Program>().WithWebHostBuilder(b =>
        {
            b.UseSetting("ACCESS_KEY", Key);
            b.UseSetting("DATA_DIR", dataDir);
            b.UseSetting("CLIENT_ROOT", "");
            b.UseSetting("CONVERSION_URL", "");
            b.UseSetting("SETTINGS_FILE", Path.Combine(dataDir, "local.settings.json"));
        });
    }

    public void Dispose()
    {
        factory.Dispose();
        Microsoft.Data.Sqlite.SqliteConnection.ClearAllPools();
        try { Directory.Delete(dataDir, true); } catch (IOException) { }
    }

    async Task<HttpClient> Admin()
    {
        var client = factory.CreateClient();
        client.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", Key);
        await client.GetAsync("/health");
        var code = File.ReadAllText(AdminLock.CodeFilePath(dataDir)).Split('\n')[0].Trim();
        var unlocked = await client.PostAsJsonAsync("/api/admin/unlock", new { pin = code });
        client.DefaultRequestHeaders.Add("X-Terra-Admin", (string)(await unlocked.Content.ReadFromJsonAsync<JsonObject>())!["token"]!);
        return client;
    }

    static PieceCode Code(string code, string mark, string? seq, string? desc = null, double? weight = null) =>
        new(0, code, mark, seq, "import", "2026-11-24T00:00:00Z", null, null, desc, weight);

    [Fact]
    public void Code128_has_start_checksum_and_stop()
    {
        // "PJJ123C": START B 104 + 48·1 + 42·2 + 42·3 + 17·4 + 18·5 + 19·6 + 35·7 = 879, mod 103 = 55.
        var m = Labels.Modules("PJJ123C");
        Assert.Equal(11 * 9 + 13, m.Sum());
        Assert.Equal(6 * 9 + 7, m.Count);
        Assert.Equal([2, 1, 1, 2, 1, 4], m.Take(6)); // START B
        Assert.Equal([3, 1, 1, 3, 2, 1], m.Skip(6 * 8).Take(6)); // checksum 55
        Assert.Equal([2, 3, 3, 1, 1, 1, 2], m.TakeLast(7)); // STOP
        for (var i = 0; i < 9; i++)
            Assert.Equal(11, m.Skip(i * 6).Take(6).Sum());
    }

    [Fact]
    public void Labels_count_pieces_per_mark_and_sequence_and_fall_back_to_the_bom()
    {
        var codes = new[]
        {
            Code("C3", "1001-B1", "2", "W12X26", 410),
            Code("C1", "1001-b1", "2"),
            Code("C2", "1001-B1", "2"),
            Code("C9", "1001-B1", "3"),
            Code("C5", "1000-C1", "2", "HSS 6X6", 900),
        };
        var bom = new List<BomRow> { new("1001-B1", "TL1", "2", null, null, null, null, null, "BEAM W12X26", 3, null, 405.5, false) };

        var all = Labels.For("26102", codes, bom);
        Assert.Equal(["C5", "C1", "C2", "C3", "C9"], all.Select(l => l.Code));
        var c2 = all.Single(l => l.Code == "C2");
        Assert.Equal(("1001-B1", "2", 2, 3, "BEAM W12X26", 405.5), (c2.Mark, c2.Sequence, c2.Index, c2.Of, c2.Description, c2.Weight));
        var c3 = all.Single(l => l.Code == "C3");
        Assert.Equal(("W12X26", 410.0), (c3.Description, c3.Weight)); // its own description and weight win
        Assert.Equal((1, 1), (all.Single(l => l.Code == "C9").Index, all.Single(l => l.Code == "C9").Of));

        Assert.Equal(["C1", "C2", "C3"], Labels.For("26102", codes, bom, mark: "1001-b1-", sequence: "2").Select(l => l.Code));
        // A reprint of one piece still says which of how many it is.
        var reprint = Assert.Single(Labels.For("26102", codes, bom, only: ["c3"]));
        Assert.Equal((3, 3), (reprint.Index, reprint.Of));
    }

    [Fact]
    public void A_bom_mark_with_no_codes_still_gets_its_pieces_when_the_job_has_other_codes()
    {
        // Job 25-351 shape: some marks have per-piece codes, others (like 52312003) only a BOM row.
        var codes = new[] { Code("C1", "52318506", "5231", "PL", 5) };
        var bom = new List<BomRow>
        {
            new("52318506", "TL1", "5231", null, null, null, null, null, "PL 3/8", 15, null, 5.0, false),
            new("52312003", "TL2", "5231", null, null, null, null, null, "ANGLE", 4, null, 12.0, false),
        };

        var all = Labels.For("25-351", codes, bom);
        // The coded mark keeps its own code; the BOM-only mark is listed with 4 codeless pieces.
        Assert.Equal(["", "", "", "", "C1"], all.Select(l => l.Code)); // ordered by mark: 52312003 before 52318506
        Assert.All(all.Where(l => l.Mark == "52312003"), l => Assert.Equal(("52312003", "5231"), (l.Mark, l.Sequence)));
        Assert.Equal(["52312003#5231#1", "52312003#5231#2", "52312003#5231#3", "52312003#5231#4"], Labels.For("25-351", codes, bom, mark: "52312003").Select(l => l.Key));
        Assert.Equal(["C1"], Labels.For("25-351", codes, bom, mark: "52318506").Select(l => l.Code));
        // A reprint of one of its codeless pieces by key still works.
        Assert.Equal(["52312003#5231#2"], Labels.For("25-351", codes, bom, only: ["52312003#5231#2"]).Select(l => l.Key));
    }

    [Fact]
    public void Labels_fill_the_free_positions_then_new_sheets()
    {
        Assert.Equal([(0, 1), (0, 2), (0, 3)], Labels.Place(3, null));
        Assert.Equal([(0, 4), (0, 30), (1, 1), (1, 2)], Labels.Place(4, [30, 4]));
        var many = Labels.Place(65, Enumerable.Range(21, 10).ToList());
        Assert.Equal((0, 21), many[0]);
        Assert.Equal((1, 1), many[10]);
        Assert.Equal((2, 25), many[^1]);

        var html = Labels.Sheet("26102", [new PieceLabel("C1<", "1001-B1", "2", 1, 3, "W12X26 & co", 405.5, "26102")], [7], "Labels");
        Assert.Contains("data-pos=\"7\"", html);
        Assert.Contains("C1&lt;", html);
        Assert.Contains("W12X26 &amp; co", html);
        Assert.Contains("QTY 1 of 3", html);
        Assert.Contains("406 lbs", html);
        Assert.Contains("JOB 26102", html);
        Assert.Equal(1, html.Split("class=\"sheet\"").Length - 1);

        // The preview draws the same label, without a sheet around it.
        var preview = Labels.Preview(new PieceLabel("C1<", "1001-B1", "2", 1, 3, "W12X26 & co", 405.5, "26102"));
        Assert.Contains("class=\"val fit\"><span>C1&lt;</span>", preview);
        Assert.Contains("QTY 1 of 3", preview);
        Assert.DoesNotContain("class=\"sheet\"", preview);
    }

    [Fact]
    public void Qr_label_is_bold_and_ruled_between_its_rows()
    {
        var l = new PieceLabel("", "10121601", "1012", 9, 11, "BEAM W12X26", 405.5, "TESTTEST", "13 FT 11");
        var html = Labels.Preview(l, LabelStyle.Qr);
        Assert.Contains("class=\"lab qrl\"", html);
        Assert.Contains("class=\"info\"", html);
        Assert.Contains(".qrl .fit { font-weight: 900; }", html);
        Assert.Contains(".qrl .info > div + div { border-top", html);
        Assert.Contains("PC 9 of 11", html);
        Assert.Contains("L 13 FT 11", html);
    }

    [Fact]
    public void Qr_label_shows_the_assembly_number_and_a_job_without_codes_takes_pieces_from_the_bom()
    {
        var qr = Labels.QrSvg("10121601");
        Assert.StartsWith("<svg class=\"qr\" viewBox=\"0 0 25 25\"", qr); // version 1 (21 modules) + 2 quiet each side
        Assert.Contains("aria-label=\"10121601\"", qr);
        Assert.Contains("M2 2h7v1h-7z", qr); // the top-left finder pattern's top edge

        var bom = new List<BomRow>
        {
            new("10121601", "TL1", "1012", null, null, null, null, null, "BEAM W12X26", 2, "20'-3 1/2\"", 405.5, false),
            new("10121601", "TLR2", "1012", null, null, null, null, null, "BEAM W12X26", 3, "20'-3 1/2\"", 405.5, false), // revision: 3 now
            new("10121602", "TL1", "1013", null, null, null, null, null, "PLATE", 1, null, 12, false),
            new("10121603", "TL1", "1013", null, null, null, null, null, "NO QTY", null, null, 1, false),
        };
        var all = Labels.For("26102", [], bom);
        // A listed assembly with no quantity still prints, as one piece (never blocks its label).
        Assert.Equal(["10121601#1012#1", "10121601#1012#2", "10121601#1012#3", "10121602#1013#1", "10121603#1013#1"], all.Select(l => l.Key));
        Assert.All(all, l => Assert.Equal("", l.Code));
        Assert.Equal("20'-3 1/2\"", all[0].Length);
        Assert.Equal((2, 3), (all[1].Index, all[1].Of));
        Assert.Equal(["10121601#1012#3"], Labels.For("26102", [], bom, only: ["10121601#1012#3"]).Select(l => l.Key));

        var html = Labels.Sheet("26102", all, null, "Labels", LabelStyle.Qr);
        Assert.Contains("class=\"lab qrl\"", html);
        Assert.Contains("aria-label=\"10121601\"", html);
        Assert.Contains("PC 3 of 3", html);
        Assert.Contains("L 20&#39;-3 1/2&quot;", html);
        Assert.Contains("SEQ 1012", html);
        Assert.DoesNotContain("class=\"bars\"", html);
        // The barcode style is unchanged.
        Assert.Contains("class=\"lab bcl\"", Labels.Sheet("26102", [new PieceLabel("C1", "1001-B1", "2", 1, 3, "W12X26", 405.5, "26102")], null, "Labels"));
    }

    [Fact]
    public async Task Prints_a_pick_and_remembers_the_part_used_sheet()
    {
        var admin = await Admin();
        var text = "Barcode,Assembly,Sequence,Description,Weight (lbs)\nC0000001Q1,1001-B1,2,W12X26,405.5\nC0000002Q1,1001-B1,2,W12X26,405.5\nC0000003Q1,1002-C1,2,HSS 6X6,900\n";
        (await admin.PostAsJsonAsync("/api/admin/jobs/26102/codes/import", new { text })).EnsureSuccessStatusCode();

        var marks = await admin.GetFromJsonAsync<JsonObject>("/api/admin/jobs/26102/labels/marks");
        Assert.Equal(3, (int)marks!["total"]!);
        Assert.Equal(0, (int)marks["missingWeight"]!);
        Assert.Equal(2, marks["marks"]!.AsArray().Count);

        var pieces = await admin.GetFromJsonAsync<JsonArray>("/api/admin/jobs/26102/labels?mark=1001-B1&seq=2");
        Assert.Equal(["C0000001Q1", "C0000002Q1"], pieces!.Select(p => (string)p!["code"]!));
        Assert.Equal("W12X26", (string)pieces![0]!["description"]!);

        var sheet = await admin.PostAsJsonAsync("/api/admin/jobs/26102/labels/sheet", new { mark = "1001-B1", seq = "2", positions = new[] { 5, 6, 7 } });
        sheet.EnsureSuccessStatusCode();
        Assert.StartsWith("text/html", sheet.Content.Headers.ContentType!.ToString());
        var html = await sheet.Content.ReadAsStringAsync();
        Assert.Contains("data-pos=\"5\"", html);
        Assert.Contains("data-pos=\"6\"", html);
        Assert.DoesNotContain("data-pos=\"7\"", html);
        Assert.Contains("QTY 2 of 2", html);

        var chosen = await admin.PostAsJsonAsync("/api/admin/jobs/26102/labels/sheet", new { codes = new[] { "c0000003q1", "C0000003Q1" } });
        Assert.Equal(1, (await chosen.Content.ReadAsStringAsync()).Split("class=\"lab bcl\"").Length - 1);

        // A code not on the job is left out; the rest still prints (the tab names it).
        var typo = await admin.PostAsJsonAsync("/api/admin/jobs/26102/labels/sheet", new { codes = new[] { "C0000003Q1", "NOPE" } });
        typo.EnsureSuccessStatusCode();
        Assert.Equal(1, (await typo.Content.ReadAsStringAsync()).Split("class=\"lab bcl\"").Length - 1);
        Assert.Equal(HttpStatusCode.BadRequest, (await admin.PostAsJsonAsync("/api/admin/jobs/26102/labels/sheet", new { positions = new[] { 31 } })).StatusCode);
        Assert.Equal(HttpStatusCode.NotFound, (await admin.PostAsJsonAsync("/api/admin/jobs/26102/labels/sheet", new { mark = "9999-X1" })).StatusCode);

        // The preview of one label, or the job's first; a code not on the job is named.
        var preview = await admin.GetAsync("/api/admin/jobs/26102/labels/preview?code=c0000003q1");
        preview.EnsureSuccessStatusCode();
        Assert.StartsWith("text/html", preview.Content.Headers.ContentType!.ToString());
        Assert.Contains("C0000003Q1", await preview.Content.ReadAsStringAsync());
        Assert.Contains("C0000001Q1", await admin.GetStringAsync("/api/admin/jobs/26102/labels/preview"));
        Assert.Equal(HttpStatusCode.NotFound, (await admin.GetAsync("/api/admin/jobs/26102/labels/preview?code=NOPE")).StatusCode);

        // The QR style: the same pick, the assembly number in a QR code.
        var qrSheet = await admin.PostAsJsonAsync("/api/admin/jobs/26102/labels/sheet", new { mark = "1001-B1", seq = "2", style = "qr" });
        var qrHtml = await qrSheet.Content.ReadAsStringAsync();
        Assert.Contains("aria-label=\"1001-B1\"", qrHtml);
        Assert.Contains("PC 2 of 2", qrHtml);
        Assert.Contains("class=\"qr\"", await admin.GetStringAsync("/api/admin/jobs/26102/labels/preview?code=C0000001Q1&style=qr"));

        // The jobs that can print labels (piece codes or a BOM).
        var jobs = await admin.GetFromJsonAsync<JsonArray>("/api/admin/labels/jobs");
        Assert.Contains("26102", jobs!.Select(j => (string)j!["job"]!));

        // The sheet in the printer: remembered, and a full one starts over.
        Assert.Empty((await admin.GetFromJsonAsync<JsonObject>("/api/admin/labels/sheet-state"))!["used"]!.AsArray());
        (await admin.PutAsJsonAsync("/api/admin/labels/sheet-state", new { used = new[] { 3, 1, 2, 2, 40 } })).EnsureSuccessStatusCode();
        Assert.Equal([1, 2, 3], (await admin.GetFromJsonAsync<JsonObject>("/api/admin/labels/sheet-state"))!["used"]!.AsArray().Select(n => (int)n!));
        (await admin.PutAsJsonAsync("/api/admin/labels/sheet-state", new { used = Enumerable.Range(1, 30) })).EnsureSuccessStatusCode();
        Assert.Empty((await admin.GetFromJsonAsync<JsonObject>("/api/admin/labels/sheet-state"))!["used"]!.AsArray());

        // Admin code required.
        var plain = factory.CreateClient();
        plain.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", Key);
        Assert.Equal(HttpStatusCode.Forbidden, (await plain.GetAsync("/api/admin/labels/sheet-state")).StatusCode);
    }

    [Fact]
    public void Nothing_about_a_missing_field_or_a_missing_code_blocks_an_assembly_label()
    {
        // Job 25-351: some marks have per-piece codes, the ones in the BOM only have quantities or none.
        var codes = new[] { Code("C1", "52318506", "5231", "PL", 5) };
        var marks = new[] { "52312003", "52312004", "52312010", "52322002", "52322003", "52322006", "52323040", "52342002", "52342003", "52342008" };
        var bom = marks.Select((m, i) => new BomRow(m, "TL1", "5231", null, null, null, null, null, null, i % 3 == 0 ? null : i, null, null, false)).ToList();
        bom.Add(new BomRow("52318506", "TL1", "5231", null, null, null, null, null, null, 15, null, 5.0, false));

        var all = Labels.For("25-351", codes, bom);
        foreach (var m in marks)
            Assert.True(all.Any(l => l.Mark == m), $"{m} must have at least one label");
        Assert.Single(all, l => l.Mark == "52312003"); // no Asm Qty = one piece
        Assert.Single(Labels.For("25-351", codes, bom, mark: "52312003"));

        // Barcode style with uncoded pieces: each prints as its assembly-number label, nothing refused.
        var html = Labels.Sheet("25-351", all, null, "Labels", LabelStyle.Barcode);
        Assert.Contains("class=\"lab qrl\"", html);
        Assert.Contains("class=\"lab bcl\"", html);
        foreach (var m in marks)
            Assert.Contains($"aria-label=\"{m}\"", html);
        Assert.Contains("class=\"bars\"", html); // the coded piece keeps its barcode

        // A missing weight or length prints blank, not a placeholder.
        var blank = Labels.Preview(new PieceLabel("", "52312003", "5231", 1, 1, null, null, "25-351"), LabelStyle.Qr);
        Assert.DoesNotContain("— lbs", blank);
        Assert.DoesNotContain("lbs", blank);
    }

    [Fact]
    public async Task Assembly_labels_print_for_a_partly_coded_job_in_barcode_style_and_ignore_unknown_codes()
    {
        var admin = await Admin();
        var text = "Barcode,Assembly,Sequence,Description,Weight (lbs)\nC0000101Q1,52318506,5231,PL,5\n";
        (await admin.PostAsJsonAsync("/api/admin/jobs/25-351/codes/import", new { text })).EnsureSuccessStatusCode();
        // A BOM with the assemblies that have no codes.
        var bomText = "Assembly,Transmittal,Sequence,Asm Qty,Asm Wt Ea (lbs),Asm Description\n52312003,TL1,5231,4,12,ANGLE\n52312004,TL1,5231,,8,ANGLE\n52318506,TL1,5231,15,5,PL\n";
        var upload = new ByteArrayContent(System.Text.Encoding.UTF8.GetBytes(bomText));
        upload.Headers.Add("X-File-Name", "bom.csv");
        (await admin.PostAsync("/api/admin/jobs/25-351/bom", upload)).EnsureSuccessStatusCode();

        var sheet = await admin.PostAsJsonAsync("/api/admin/jobs/25-351/labels/sheet", new { mark = "52312003", seq = "5231", style = "barcode", codes = new[] { "52312003#5231#1", "NOPE" } });
        Assert.Equal(HttpStatusCode.OK, sheet.StatusCode);
        var html = await sheet.Content.ReadAsStringAsync();
        Assert.Contains("aria-label=\"52312003\"", html);
        Assert.Contains("PC 1 of 4", html);

        var preview = await admin.GetAsync("/api/admin/jobs/25-351/labels/preview?code=52312004%235231%231&style=barcode");
        Assert.Equal(HttpStatusCode.OK, preview.StatusCode);
        Assert.Contains("class=\"qr\"", await preview.Content.ReadAsStringAsync());
    }

    [Fact]
    public void A_typed_count_above_the_known_pieces_makes_the_extra_labels()
    {
        var bom = new List<BomRow> { new("52321010", "TL1", "5232", null, null, null, null, null, "PL", 1, null, 12.0, false) };
        // One piece known; the pick asks for 3 of it.
        var pick = Labels.For("25-351", [], bom, only: ["52321010#5232#1", "52321010#5232#2", "52321010#5232#3"]);
        Assert.Equal(["52321010#5232#1", "52321010#5232#2", "52321010#5232#3"], pick.Select(l => l.Key));
        Assert.All(pick, l => Assert.Equal(3, l.Of));
        Assert.All(pick, l => Assert.Equal("PL", l.Description));
        Assert.Equal(12, pick[2].Weight);
        // Asking for keys past the list leaves the others out.
        Assert.Equal(["52321010#5232#2"], Labels.For("25-351", [], bom, only: ["52321010#5232#2"]).Select(l => l.Key));
    }

    [Fact]
    public void PowerFab_assemblies_fill_in_marks_the_bom_does_not_list()
    {
        const string reply = """
            {"JobNumber":"25-351","Assembly":[
              {"MainMark":"52312003","DrawingNumber":"52312003","AssemblyQuantity":"4","AssemblySequence":{"Sequence":"5231","Quantity":"4"}},
              {"MainMark":"52322006","AssemblySequence":[{"Sequence":"5232","Quantity":"2"},{"Sequence":"5233","Quantity":"1"}]}
            ]}
            """;
        var rows = PowerFabSlot.LabelRows(System.Text.Json.Nodes.JsonNode.Parse(reply));
        Assert.Equal([("52312003", "5231", 4), ("52322006", "5232", 2), ("52322006", "5233", 1)], rows.Select(r => (r.Mark, r.Sequence!, r.Qty!.Value)));

        // Through the labels: the PowerFab marks print their pieces, with no description or weight made up.
        var all = Labels.For("25-351", [], rows);
        Assert.Equal(7, all.Count);
        Assert.All(all, l => Assert.Null(l.Weight));
        Assert.Equal(["52312003#5231#1", "52312003#5231#2", "52312003#5231#3", "52312003#5231#4"], Labels.For("25-351", [], rows, mark: "52312003").Select(l => l.Key));
    }
}
