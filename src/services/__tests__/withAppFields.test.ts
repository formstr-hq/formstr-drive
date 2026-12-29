import { beforeEach, describe, expect, it, vi } from "vitest";
import { withAppFields, type FileMetadata } from "../../types/metadata";
import { fileIndexStore } from "../fileIndex";


/** What @formstr/drive-sdk 0.2.1 wrote for a file at the drive's root. */
const sdkFile = {
  name: "resume.pdf",
  size: 10,
  type: "application/pdf",
  parent: "",
  uploadedAt: 1700000000000,
  servers: ["https://blossom.example.com"],
  encryptionKey: "01".repeat(32),
  encryptionAlgorithm: "aes-gcm",
  blobHash: "ab".repeat(32),
  chunkSize: 65536,
} as unknown as FileMetadata;

/** The files the root folder shows: FileList keeps those whose `folder` equals the open one. */
async function listed(file: FileMetadata): Promise<FileMetadata[]> {
  const onFiles = vi.fn();
  const unsubscribe = fileIndexStore.subscribe(onFiles);
  fileIndexStore.write("d1", 1000, file);
  await Promise.resolve();
  unsubscribe();
  const files: FileMetadata[] = onFiles.mock.calls.at(-1)?.[0] ?? [];
  return files.filter((f) => f.folder === "/");
}

describe("withAppFields", () => {
  beforeEach(() => fileIndexStore.clear());

  it("makes a spec-shaped file show up in the root folder", async () => {
    expect(await listed(sdkFile)).toEqual([]); // the bug
    fileIndexStore.clear();
    expect(await listed(withAppFields(sdkFile, "d1"))).toMatchObject([
      { id: "d1", folder: "/", server: "https://blossom.example.com", name: "resume.pdf" },
    ]);
  });

  it("changes nothing on a file this app wrote", () => {
    const own = { ...sdkFile, id: "own", folder: "/work", server: "https://other.example.com" };
    expect(withAppFields(own, "d1")).toEqual(own);
  });

  it("keeps an old chunked file without an id hidden", async () => {
    const legacy = { ...sdkFile, blobHash: undefined, chunkSize: undefined, chunks: [{ hash: "cd".repeat(32) }] };
    expect(await listed(withAppFields(legacy as FileMetadata, "d1"))).toEqual([]);
  });
});
