import { z } from "zod";

// One direct VK message. Leave space for base64 in the bounded V1 history.
export const fileCount = 10;
export const fileBytes = 1_000_000;
const formats = {
  "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp", "application/pdf": "pdf",
} as const;

// Classify bytes rather than trusting the remote extension or MIME header.
// Never interpret the file, dereference a URL or accept a local path here.
function detect(bytes: Buffer): keyof typeof formats | undefined {
  const has = (signature: string, offset = 0) => bytes.subarray(offset, offset + signature.length).toString("latin1") === signature;
  if (has("\x89PNG\r\n\x1a\n") && has("IHDR", 12) && has("IEND\xaeB\x60\x82", bytes.length - 8)) return "image/png";
  if (has("\xff\xd8\xff") && has("\xff\xd9", bytes.length - 2)) return "image/jpeg";
  if (has("RIFF") && has("WEBPVP8", 8) && bytes.readUInt32LE(4) + 8 === bytes.length) return "image/webp";
  if (has("%PDF-") && bytes.subarray(-1024).toString("latin1").trimEnd().endsWith("%%EOF")) return "application/pdf";
  return;
}

export const partID = z.string().regex(/^prt_[a-f0-9]{12}[a-zA-Z0-9]{14}$/);
export const inlineFile = z.object({
  type: z.literal("file"), id: partID, mime: z.enum(["image/png", "image/jpeg", "image/webp", "application/pdf"]),
  filename: z.string().max(16), url: z.string().max(4 * Math.ceil(fileBytes / 3) + 32),
}).strict();

export function encodeFile(bytes: Buffer, index: number, image: boolean) {
  const mime = detect(bytes);
  if (!mime || (image && mime === "application/pdf")) throw Error("Unsupported VK file");
  return { type: "file" as const, mime, filename: "vk-" + index + "." + formats[mime],
    url: "data:" + mime + ";base64," + bytes.toString("base64") };
}

export function validInlineFiles([, ...files]: [unknown, ...z.infer<typeof inlineFile>[]]) {
  let remaining = fileBytes;
  return files.length <= fileCount && files.every((file, i) => {
    const prefix = "data:" + file.mime + ";base64,";
    if (file.filename !== "vk-" + (i + 1) + "." + formats[file.mime] || !file.url.startsWith(prefix)) return false;
    const data = file.url.slice(prefix.length);
    const bytes = Buffer.from(data, "base64");
    remaining -= bytes.length;
    return remaining >= 0 && bytes.toString("base64") === data && detect(bytes) === file.mime;
  });
}
