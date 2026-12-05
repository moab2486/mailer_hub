import assert from "node:assert/strict";
import { deflateRawSync } from "node:zlib";
import test from "node:test";
import { ContactImportError, parseContactImport } from "../src/contact-import.js";

function crc32(buffer: Buffer) {
  let crc = 0xffffffff;
  for (const byte of buffer) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function makeZip(entries: Record<string, string>) {
  const localRecords: Buffer[] = [];
  const centralRecords: Buffer[] = [];
  let localOffset = 0;
  for (const [filename, value] of Object.entries(entries)) {
    const name = Buffer.from(filename);
    const data = Buffer.from(value);
    const compressed = deflateRawSync(data);
    const checksum = crc32(data);
    const local = Buffer.alloc(30 + name.length + compressed.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(checksum, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    name.copy(local, 30);
    compressed.copy(local, 30 + name.length);
    localRecords.push(local);

    const central = Buffer.alloc(46 + name.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(8, 10);
    central.writeUInt32LE(checksum, 16);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(localOffset, 42);
    name.copy(central, 46);
    centralRecords.push(central);
    localOffset += local.length;
  }

  const centralDirectory = Buffer.concat(centralRecords);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(centralRecords.length, 8);
  end.writeUInt16LE(centralRecords.length, 10);
  end.writeUInt32LE(centralDirectory.length, 12);
  end.writeUInt32LE(localOffset, 16);
  return Buffer.concat([...localRecords, centralDirectory, end]);
}

function makeXlsx() {
  return makeZip({
    "[Content_Types].xml": `<?xml version="1.0" encoding="UTF-8"?>
      <Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
        <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
        <Default Extension="xml" ContentType="application/xml"/>
        <Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
        <Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
      </Types>`,
    "_rels/.rels": `<?xml version="1.0" encoding="UTF-8"?>
      <Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
        <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
      </Relationships>`,
    "xl/workbook.xml": `<?xml version="1.0" encoding="UTF-8"?>
      <workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
        <sheets><sheet name="Contacts" sheetId="1" r:id="rId1"/></sheets>
      </workbook>`,
    "xl/_rels/workbook.xml.rels": `<?xml version="1.0" encoding="UTF-8"?>
      <Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
        <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
      </Relationships>`,
    "xl/worksheets/sheet1.xml": `<?xml version="1.0" encoding="UTF-8"?>
      <worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>
        <row r="1"><c r="A1" t="inlineStr"><is><t>email</t></is></c><c r="B1" t="inlineStr"><is><t>company</t></is></c></row>
        <row r="2"><c r="A2" t="inlineStr"><is><t>ADA@example.com</t></is></c><c r="B2" t="inlineStr"><is><t>Example Co</t></is></c></row>
      </sheetData></worksheet>`,
  });
}

test("CSV import normalizes email and maps optional/custom columns", async () => {
  const rows = await parseContactImport(
    Buffer.from(" email ,first_name,last_name,Company\r\n ADA@Example.COM ,Ada,Lovelace,Analytical Engines\r\n"),
    "contacts.csv",
  );
  assert.deepEqual(rows, [{
    rowNumber: 2,
    email: "ada@example.com",
    firstName: "Ada",
    lastName: "Lovelace",
    marketingConsentAt: null,
    marketingConsentSource: null,
    customFields: { company: "Analytical Engines" },
    errors: [],
  }]);
});

test("CSV import ignores exported verification and suppression metadata", async () => {
  const rows = await parseContactImport(
    Buffer.from("email,first_name,_verification_status,_suppressed,company\nada@example.com,Ada,VALID,false,Example\n"),
    "contacts.csv",
  );
  assert.deepEqual(rows[0]?.customFields, { company: "Example" });
  assert.deepEqual(rows[0]?.errors, []);
});

test("CSV import records consent provenance and rejects incomplete consent metadata", async () => {
  const rows = await parseContactImport(
    Buffer.from("email,consent_at,consent_source\nada@example.com,2026-11-30T12:00:00Z,Signup form\n"),
    "contacts.csv",
  );
  assert.equal(rows[0]?.marketingConsentAt?.toISOString(), "2026-11-30T12:00:00.000Z");
  assert.equal(rows[0]?.marketingConsentSource, "Signup form");
  assert.deepEqual(rows[0]?.errors, []);

  const incomplete = await parseContactImport(
    Buffer.from("email,consent_at,consent_source\nada@example.com,,Signup form\n"),
    "contacts.csv",
  );
  assert.deepEqual(incomplete[0]?.errors, ["requires both consent_at and consent_source to record marketing consent"]);
});

test("CSV import reports invalid addresses and rejects ambiguous headers", async () => {
  const rows = await parseContactImport(Buffer.from("email,company\ninvalid,Example\n"), "contacts.csv");
  assert.deepEqual(rows[0]?.errors, ["has an invalid email address"]);
  await assert.rejects(
    parseContactImport(Buffer.from("email,Email\none@example.com,two@example.com\n"), "contacts.csv"),
    ContactImportError,
  );
});

test("XLSX import reads the first sheet, rejects invalid archives and caps expanded files", async () => {
  const workbook = makeXlsx();
  const rows = await parseContactImport(workbook, "contacts.xlsx");
  assert.equal(rows[0]?.email, "ada@example.com");
  assert.deepEqual(rows[0]?.customFields, { company: "Example Co" });
  await assert.rejects(parseContactImport(Buffer.from("not an xlsx"), "contacts.xlsx"));

  const expandedArchive = Buffer.from(workbook);
  const endOffset = expandedArchive.length - 22;
  const centralDirectoryOffset = expandedArchive.readUInt32LE(endOffset + 16);
  expandedArchive.writeUInt32LE(32 * 1024 * 1024 + 1, centralDirectoryOffset + 24);
  await assert.rejects(parseContactImport(expandedArchive, "contacts.xlsx"), /too large/);
});

test("unsupported import file types are rejected", async () => {
  await assert.rejects(parseContactImport(Buffer.from("data"), "contacts.xls"), ContactImportError);
});

test("imports reject more custom fields than the contact API supports", async () => {
  const headers = ["email", ...Array.from({ length: 51 }, (_, index) => `field_${index}`)];
  await assert.rejects(
    parseContactImport(Buffer.from(`${headers.join(",")}\nada@example.com,${Array(51).fill("value").join(",")}\n`), "contacts.csv"),
    /at most 50 custom fields/,
  );
});
