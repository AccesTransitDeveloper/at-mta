# IRS 1099-NEC templates

Unmodified public IRS forms, retrieved November 15, 2026:

- `1099-nec-2025.pdf`: https://www.irs.gov/pub/irs-prior/f1099nec--2025.pdf
  (revision April 2025; calendar year 2025)
- `1099-nec-2026.pdf`: https://www.irs.gov/pub/irs-pdf/f1099nec.pdf
  (revision December 2026; calendar year 2026)

These small static templates are bundled into the server. Generated documents
contain only Copy B and its recipient instructions (source pages 4 and 5).
Never expose Copy A as a printable IRS submission. Future years require an
explicitly reviewed template and field mapping; do not reuse an older layout.

PDFs are generated on demand from structured, access-controlled snapshots.
No generated PDF bytes are stored in PostgreSQL or the server filesystem.
