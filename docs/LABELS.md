# Piece labels

The admin board's **Labels** tab prints a label for each piece code (barcode) of a job, on
**Avery 5160** sheets: 30 labels to a letter sheet, 3 across and 10 down, each 2-5/8 in x 1 in.
The server makes the labels itself from what it has on file, so PowerFab isn't needed.

## Two label styles

**Label style** at the top of the tab switches between them (the tab remembers the choice):

- **Barcode per piece**: a Code 128 barcode of the piece's own code (below).
- **QR assembly number**: a QR code of just the assembly number (mark), with the piece's details
  beside it, all in bold with a thin rule between the rows. A job with no piece codes can still print these: its pieces come from the job's BOM
  (Asm Qty of each mark and sequence, a revision's quantity winning), so only this style is
  offered for it.

```
 ▛▀▜ ▖▛▀▜ │ 55318500
 ▌▚▐▝▘▌▚▐ │ SEQ 5531      PC 1 of 88
 ▙▄▟▗▚▙▄▟ │ CLIP ANGLE L4X4X3/8
 ▗▘▚▖▝▚▖▘ │ L 0'-9             1 lbs
 ▙▄▟ ▚▘▞▖ │ JOB TESTTEST
```

![QR labels](img/labels-qr-sheet.png)

The length (L) comes from the BOM's Asm Length; it is left blank when the job has no BOM.

A job that has piece codes for some marks but not others still lists the rest: a mark and sequence
only on the BOM (no codes) takes its pieces from Asm Qty. Those pieces have no barcode, so in the
barcode style each one prints as its assembly-number (QR) label, in the same run.

A typed assembly that the BOM doesn't list still prints when PowerFab has it: the labels take the
quantity PowerFab gives (GetAssemblies). PowerFab doesn't give a per-piece weight or description
here, so those stay blank for such marks. A count typed above the pieces the job knows (for
example `52321010 3` when it has one) prints that many labels in full.

Nothing blocks a print. A typed assembly the job doesn't have, or a code not on its list, is
named on the tab and left out; everything else still prints. A missing weight, length or
description prints blank. A BOM mark with no Asm Qty prints one piece.

## What a barcode label says

```
 ||| |||| || ||| | |||| ||  ← Code 128 barcode of the piece code
          C9227605Q1
 10124520            SEQ 1012
 HSS 6X6X1/2, A500C
 QTY 1 of 12   351 lbs   JOB 26418
```

Everything below the barcode fills the label to its bottom edge in bold. The code under the
barcode is the biggest line after the mark, so it reads at arm's length. Each line is sized to
the biggest text that fits, so short marks and numbers print large and a long description
shrinks to fit (cut with "…" only below 5 pt) instead of running off the label.

- **QTY n of N**: this piece among all the codes of its mark and sequence. A reprint of one piece
  still says which of how many it is.
- **Description and weight** come from the code list: import it with `Description` and
  `Weight (lbs)` columns (the facility export has both), or a plain list
  `code, mark, sequence, description, weight`. A code without them takes the description and
  "Asm Wt Ea" of its mark from the job's BOM, if one is uploaded. The tab says how many labels
  would print without a description or weight.

## Printing

The tab has three steps; on a wide screen step 3 stays on the right while you work.

1. Pick the **job** (top).
2. **What to print**:
   - **Whole job**: every code, by assembly and sequence.
   - **Assemblies**: type the marks like a print dialog's pages box:
     `10121601-10121610, 10121615, 1012*`. Commas (or spaces, or new lines) between, a dash (or
     `to`) for a range, `*` and `?` as wildcards. A range works when both ends differ in only one
     run of digits (`B1-B12`, `10121601-10121610`); a mark with a dash in it (`1001-C1`) still
     matches itself. Or open **Or tap them** and tap assemblies to add them.
     A number after an assembly is how many stickers of it: `52312003-4` prints 4 of its pieces
     (the first 4, like Quantities). It only counts when the part before the dash is a mark the job
     has and the number is shorter than the mark, so ranges (`10121601-10121610`) and marks with a
     dash of their own (`1001-C1`) are unchanged. A count larger than the pieces prints all of them
     and says so.
   - **How many each** (under the assemblies box): the default for assemblies typed without a
     number. Blank = all their pieces. A typed number always wins over it.
   - **Quantities**: paste or type assemblies with how many of each, one a line:
     `10121601 4`, `10121601 x 4`, or two columns pasted from a spreadsheet. It prints the first 4
     pieces (1 to 4 of N). A mark on its own is 1, and the same mark again takes the next pieces,
     so pasting a mark 4 times prints its pieces 1 to 4. Only sequences narrows it first. Asking
     for more than there are prints all of them and says so. Ticks still work afterwards.
   - **Barcodes** (jobs with piece codes): scan, paste or type codes to replace torn or lost labels; ranges work the same
     way (`C9227630Q1-C9227640Q1` = every code on the job in between).
   - **Only sequences** / **Only pieces (QTY n of N)** narrow Whole job and Assemblies, with the
     same syntax (`1012, 1015-1018`; `1-3, 7`).
   - Anything typed that matches nothing is named in red, and nothing prints until it's fixed.
     The pieces in the pick are listed with ticks; untick any you don't want.
3. **The sheet in the printer**: tap the positions already peeled off (grey, "used"), or type
   them (`1-12, 15`), or type **Or start at** (e.g. 8 = positions 1-7 used). Labels go into the
   free positions in order (green, #1, #2, ...); anything more goes onto new sheets. To leave a
   free position empty just this once, switch the tap to **Leave empty this time**.
4. **Check and print**: the preview shows a label of the pick exactly as it prints (the server
   draws it with the same code as the sheet), with ‹ › to step through and where it lands on the
   sheet; **Preview** on a row jumps to that piece. **Print** opens the sheet in a new tab. Print it
   at **100 %** (Scale: Actual size or Default, not Fit to page) with **Margins: None**. Test on
   plain paper held against a label sheet first.
5. **Yes, it printed** marks the positions it used, so next time starts where this one stopped.
   The server keeps this one sheet's state (shared by every PC using the admin board). A full
   sheet starts over; **New sheet** does the same by hand.

## Routes (admin code required)

| Method | Path | What |
| --- | --- | --- |
| GET | `/api/admin/labels/jobs` | `[{ job, codes, bom }]`: jobs with piece codes or a BOM. |
| GET | `/api/admin/jobs/{job}/labels/marks` | `{ job, marks: [{ mark, sequence, count }], total, codes, missingWeight, missingDescription }` (`codes` 0 = pieces from the BOM) |
| GET | `/api/admin/jobs/{job}/labels?mark=&seq=` | The labels of a pick (no mark = the whole job, in print order): `[{ key, code, mark, sequence, index, of, description, weight, length }]`. `key` = the code, or `mark#sequence#n` for a BOM piece. |
| GET | `/api/admin/jobs/{job}/labels/preview?code=&style=` | One label as it prints (HTML, scaled to its frame): that key, or the job's first. `style` = `barcode` (default) or `qr`. 404 names a key not on the job. |
| POST | `/api/admin/jobs/{job}/labels/sheet` | `{ mark?, seq?, codes?, positions?, style? }` → the printable page (HTML). `codes` = only these keys; `positions` = free positions (1-30) on the first sheet, in order. 400 names keys not on the job, or barcode style for a job without codes. |
| GET / PUT | `/api/admin/labels/sheet-state` | `{ used: [1-30] }`: the positions used on the sheet in the printer. |
