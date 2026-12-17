# Piece labels

The admin board's **Labels** tab prints a label for each piece code (barcode) of a job, on
**Avery 5160** sheets: 30 labels to a letter sheet, 3 across and 10 down, each 2-5/8 in x 1 in.
The server makes the labels itself from what it has on file, so PowerFab isn't needed.

## What a label says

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
   - **Barcodes**: scan, paste or type codes to replace torn or lost labels; ranges work the same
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
| GET | `/api/admin/jobs/{job}/labels/marks` | `{ job, marks: [{ mark, sequence, count }], total, missingWeight, missingDescription }` |
| GET | `/api/admin/jobs/{job}/labels?mark=&seq=` | The labels of a pick (no mark = the whole job, in print order): `[{ code, mark, sequence, index, of, description, weight }]` |
| GET | `/api/admin/jobs/{job}/labels/preview?code=` | One label as it prints (HTML, scaled to its frame): that code, or the job's first. 404 names a code not on the job. |
| POST | `/api/admin/jobs/{job}/labels/sheet` | `{ mark?, seq?, codes?, positions? }` → the printable page (HTML). `codes` = only these; `positions` = free positions (1-30) on the first sheet, in order. 400 names codes not on the job's list. |
| GET / PUT | `/api/admin/labels/sheet-state` | `{ used: [1-30] }`: the positions used on the sheet in the printer. |
