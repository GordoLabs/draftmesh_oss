// The BlobStore contract over the in-memory implementation every test and the
// fixture host take (#1407 wave C unit 2).
import { describe, it } from "vitest";
import { MemoryBlobStore } from "../src/store/blob-store.js";
import { blobStoreContractCases } from "../src/store/blob-store-contract.js";

describe("MemoryBlobStore — BlobStore contract", () => {
  for (const c of blobStoreContractCases()) {
    it(c.name, () => c.run(async () => new MemoryBlobStore()));
  }
});
