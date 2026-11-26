import { PDFDocument, StandardFonts, PDFTextField, PDFDict, PDFName } from "pdf-lib";
import { GenerateDriver1099Body } from "@workspace/api-zod";
import type { z } from "zod/v4";
import template2025 from "../../assets/tax/1099-nec-2025.pdf";
import template2026 from "../../assets/tax/1099-nec-2026.pdf";

export type Tax1099Input = z.infer<typeof GenerateDriver1099Body>;
export type TaxYear = 2025 | 2026;
export type Tax1099Snapshot = {
  id: string;
  year: TaxYear;
  driverId: number;
  createdAt: string;
  createdByRole: string;
  corrected: boolean;
  compensation: string;
  filingStatus: "not_filed";
  input: Tax1099Input;
};

const US_STATES = new Set("AL AK AZ AR CA CO CT DE DC FL GA HI ID IL IN IA KS KY LA ME MD MA MI MN MS MO MT NE NV NH NJ NM NY NC ND OH OK OR PA RI SC SD TN TX UT VT VA WA WV WI WY AS GU MP PR VI".split(" "));

// Plain decimal input -> exact integer cents; never compute tax amounts from fares.
export function amountCents(value: string): number {
  if (value === "") return 0;
  if (!/^\d{1,9}(\.\d{1,2})?$/.test(value)) throw new Error("Invalid amount");
  const [whole, fraction = ""] = value.split(".");
  return Number(whole) * 100 + Number(fraction.padEnd(2, "0"));
}

export function money(value: string): string {
  const cents = amountCents(value);
  return `${Math.floor(cents / 100)}.${String(cents % 100).padStart(2, "0")}`;
}

export function normalizeTaxInput(input: Tax1099Input): Tax1099Input {
  return {
    ...Object.fromEntries(Object.entries(input).map(([key, value]) => [
      key, typeof value === "string" ? value.trim() : value,
    ])) as Tax1099Input,
    payerState: input.payerState.trim().toUpperCase(),
    recipientState: input.recipientState.trim().toUpperCase(),
    stateLines: input.stateLines.map((line) => ({
      state: line.state.trim().toUpperCase(),
      payerStateNumber: line.payerStateNumber.trim(),
      withheld: line.withheld.trim(),
      income: line.income.trim(),
    })),
  };
}

export function generationErrors(input: Tax1099Input, year: TaxYear): string[] {
  const errors: string[] = [];
  const required = [
    "payerName", "payerStreet", "payerCity", "payerPhone", "payerTin",
    "recipientName", "recipientStreet", "recipientCity", "recipientTinLast4",
    "compensation",
  ] as const;
  if (required.some((field) => input[field] === "")) errors.push("Complete payer, recipient, TIN and compensation fields.");
  for (const party of ["payer", "recipient"] as const) {
    if (!US_STATES.has(input[`${party}State`])) errors.push(`Enter a valid US state or territory for ${party}.`);
    if (!/^\d{5}(-\d{4})?$/.test(input[`${party}Zip`])) errors.push(`Enter a valid US ZIP code for ${party}.`);
  }
  if (input.payerPhone.replace(/\D/g, "").length < 10) errors.push("Enter the payer's phone number including area code.");
  if (!/^\d{9}$/.test(input.payerTin) || /^(\d)\1{8}$/.test(input.payerTin)) errors.push("Enter the company's nine-digit EIN from its tax records.");
  if (!/^\d{4}$/.test(input.recipientTinLast4)) errors.push("Enter only the last four digits of the recipient's W-9 TIN.");
  if (!input.reviewed) errors.push("Confirm accountant review of W-9 information and actual reportable payments.");
  if (year === 2025 && (amountCents(input.cashTips) !== 0 || amountCents(input.overtime) !== 0 || input.occupationCode !== "")) {
    errors.push("Separate tips, occupation codes and overtime boxes are supported only on the 2026 form.");
  }
  if (amountCents(input.cashTips) > amountCents(input.compensation) || amountCents(input.overtime) > amountCents(input.compensation)) {
    errors.push("Tips and overtime must already be included in total compensation and cannot exceed it.");
  }
  if (year === 2026 && amountCents(input.cashTips) > 0 && input.occupationCode === "") {
    errors.push("Enter the applicable Treasury Tipped Occupation Code from the IRS instructions.");
  }
  for (const line of input.stateLines) {
    if (!US_STATES.has(line.state) || !line.payerStateNumber || line.income === "" || line.withheld === "") {
      errors.push("Complete each state tax line, or remove unused lines.");
    }
  }
  // Standard IRS Latin fonts: fail clearly rather than silently corrupt legal names.
  for (const value of Object.values(input)) {
    if (typeof value === "string" && /[^\x20-\x7e]/.test(value)) {
      errors.push("Use the Latin-character spelling from the US tax records; unsupported characters cannot be printed.");
      break;
    }
  }
  if (input.stateLines.some((line) => /[^\x20-\x7e]/.test(line.payerStateNumber))) {
    errors.push("Use Latin characters in the state payer number.");
  }
  return errors;
}

export function documentSummary(snapshot: Tax1099Snapshot) {
  const { id, year, createdAt, corrected, compensation, filingStatus } = snapshot;
  return { id, year, createdAt, corrected, compensation, filingStatus };
}

export async function render1099(snapshot: Tax1099Snapshot): Promise<Uint8Array> {
  const input = snapshot.input;
  const document = await PDFDocument.load(snapshot.year === 2025 ? template2025 : template2026);
  // Remove unsupported legacy XFA explicitly before using standard AcroForm fields.
  document.catalog.lookup(PDFName.of("AcroForm"), PDFDict).delete(PDFName.of("XFA"));
  const form = document.getForm();
  const font = await document.embedFont(StandardFonts.Helvetica);
  const fields = form.getFields().filter((field) => field.getName().includes(".CopyB[0]."));
  const set = (index: number, value: string) => {
    const field = fields.find((candidate) => candidate.getName().endsWith(`.f2_${index}[0]`));
    if (!(field instanceof PDFTextField)) throw new Error("IRS template field mapping changed");
    const rectangle = field.acroField.getWidgets()[0].getRectangle();
    const lines = value.split("\n");
    const longest = Math.max(...lines.map((line) => font.widthOfTextAtSize(line, 10)), 1);
    const lineHeight = lines.length > 1
      ? (rectangle.height - 2) / (lines.length * 1.2)
      : rectangle.height - 1;
    const size = Math.min(10, 10 * (rectangle.width - 5) / longest, lineHeight);
    if (size < 6) throw new Error("Tax text is too long for the IRS form. Use an appropriate tax-record abbreviation.");
    field.setFontSize(size);
    if (lines.length > 1) field.enableMultiline();
    field.setText(value);
  };
  set(1, String(snapshot.year));
  const tin = input.recipientTinType === "ein"
    ? `XX-XXX${input.recipientTinLast4}` : `XXX-XX-${input.recipientTinLast4}`;
  const ein = `${input.payerTin.slice(0, 2)}-${input.payerTin.slice(2)}`;
  const payerCity = `${input.payerCity}, ${input.payerState} ${input.payerZip}`;
  const recipientCity = `${input.recipientCity}, ${input.recipientState} ${input.recipientZip}`;
  if (snapshot.year === 2025) {
    set(2, `${input.payerName}\n${input.payerStreet}\n${payerCity}\n${input.payerPhone}`);
    set(3, ein); set(4, tin); set(5, input.recipientName);
    set(6, input.recipientStreet); set(7, recipientCity);
    set(8, `MTA-${snapshot.driverId}`); set(9, money(input.compensation));
    if (input.federalWithheld !== "") set(11, money(input.federalWithheld));
    input.stateLines.forEach((line, i) => {
      set(12 + i, money(line.withheld));
      set(14 + i, `${line.state} ${line.payerStateNumber}`);
      set(16 + i, money(line.income));
    });
  } else {
    set(2, input.payerName); set(3, input.payerStreet); set(5, input.payerCity);
    set(6, input.payerPhone); set(7, input.payerState); set(8, "US"); set(9, input.payerZip);
    set(10, ein); set(11, tin); set(12, input.recipientName);
    set(13, input.recipientStreet); set(15, input.recipientCity);
    set(16, input.recipientState); set(17, "US"); set(18, input.recipientZip);
    set(19, `MTA-${snapshot.driverId}`); set(20, money(input.compensation));
    if (input.cashTips !== "") set(21, money(input.cashTips));
    const [code1 = "", code2 = ""] = input.occupationCode.split(",");
    set(22, code1); set(23, code2);
    if (input.overtime !== "") set(24, money(input.overtime));
    if (input.federalWithheld !== "") set(26, money(input.federalWithheld));
    input.stateLines.forEach((line, i) => {
      set(27 + i, money(line.withheld));
      set(29 + i, `${line.state} ${line.payerStateNumber}`);
      set(31 + i, money(line.income));
    });
  }
  if (input.corrected) {
    const corrected = fields.find((field) => field.getName().endsWith(".c2_1[0]"));
    if (!corrected) throw new Error("IRS corrected checkbox missing");
    form.getCheckBox(corrected.getName()).check();
  }
  form.updateFieldAppearances(font);
  form.flatten();
  const output = await PDFDocument.create();
  // Pages are fixed and verified against both retained IRS revisions.
  const pages = await output.copyPages(document, [3, 4]);
  pages.forEach((page) => output.addPage(page));
  output.setTitle(`1099-NEC ${snapshot.year} - Recipient Copy B`);
  output.setSubject("Recipient copy only. Generated by MTA CRM; IRS filing is not performed by this application.");
  output.setProducer("Accessible Transit MTA CRM");
  output.setCreationDate(new Date(snapshot.createdAt));
  output.setModificationDate(new Date(snapshot.createdAt));
  return output.save();
}
