import { describe, it, expect, vi, beforeEach } from "vitest";
import { applyUploadEndpoint } from "../endpoints/uploadEndpoint";

const post = vi.hoisted(() => vi.fn());

vi.mock("@elody/base-graphql", () => ({
  AuthRESTDataSource: class {
    post = post;
  },
  getCurrentEnvironment: () => ({
    api: { collectionApiUrl: "http://collection-api" },
  }),
  extractErrorCode: vi.fn(() => 500),
}));
vi.mock("../generated-types/type-defs", () => ({
  Entitytyping: { BaseEntity: "BaseEntity" },
}));

const uploadSingle = async (query: Record<string, string>) => {
  const handlers: Record<string, (req: any, res: any) => Promise<void>> = {};
  applyUploadEndpoint({
    post: (path: string, handler: any) => (handlers[path] = handler),
  } as any);
  const response = { end: vi.fn(), status: vi.fn().mockReturnThis() };
  await handlers["/api/upload/single"](
    { query, body: {}, headers: {}, session: {} },
    response,
  );
  return response;
};

describe("POST /api/upload/single without an entity", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    post.mockResolvedValue("http://storage/upload-with-ticket/x");
  });

  it.each([
    "a.jpg",
    "a&create_mediafile=0.jpg",
    "a#1.jpg",
    "50%.jpg",
    "a+b c.jpg",
  ])(
    "passes the file name %s on without changing the other parameters",
    async (filename) => {
      await uploadSingle({ filename });

      const url = new URL(post.mock.calls[0][0]);
      expect([...url.searchParams]).toEqual([
        ["create_mediafile", "1"],
        ["mediafile_filename", filename],
      ]);
      expect(url.hash).toBe("");
    },
  );
});
