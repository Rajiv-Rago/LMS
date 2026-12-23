import { validateFileMagic } from "./fileMagic";

const zip = (entry: string) =>
  Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.alloc(26), Buffer.from(entry)]);
const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const bmp = Buffer.from([0x42, 0x4d, 70, 0, 0, 0, 0, 0, 0, 0, 54, 0, 0, 0, 40, 0, 0, 0]);
const text = Buffer.from("plain text");

describe("validateFileMagic", () => {
  it.each([
    ["essay.docx", zip("word/document.xml")],
    ["marks.XLSX", zip("xl/workbook.xml")],
    ["talk.pptx", zip("ppt/presentation.xml")],
    ["essay.odt", zip("content.xml")],
    ["code.zip", zip("main.py")],
    ["empty.zip", Buffer.from([0x50, 0x4b, 0x05, 0x06])],
    ["photo.png", png],
    ["photo.jpeg", Buffer.from([0xff, 0xd8, 0xff, 0xe0])],
    ["scan.pdf", Buffer.from("\n%PDF-1.7")],
    ["notes.txt", text],
    ["notes.txt", Buffer.from("BMW is a car maker")],
    ["notes.txt", Buffer.from("Example WEBP image")],
    ["image.bmp", bmp],
    ["image.webp", Buffer.from("RIFF\x24\0\0\0WEBPVP8 ", "latin1")],
    ["model.blend", text],
  ])("accepts %s", (name, content) => {
    expect(validateFileMagic(content, name)).toBeNull();
  });

  it.each([
    ["fake.pdf", text],
    ["fake.png", text],
    ["fake.jpg", png],
    ["fake.docx", text],
    ["renamed.docx", zip("main.py")],
    ["renamed.xlsx", zip("word/document.xml")],
    ["photo.txt", png],
    ["image.txt", bmp],
    ["fake.bmp", Buffer.from("BMW is a car maker")],
    ["fake.webp", Buffer.from("Example WEBP image")],
    ["sound.webp", Buffer.from("RIFF\x24\0\0\0WAVEfmt ", "latin1")],
    ["empty.pdf", Buffer.alloc(0)],
  ])("rejects %s", (name, content) => {
    expect(validateFileMagic(content, name)).toContain("does not match extension");
  });
});
