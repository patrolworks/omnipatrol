import { z } from "zod";
import {
  CODEBASE_TOOL,
  type ContextRequest,
  contextRequest,
  contextResponse,
  DOCUMENTATION_TOOL,
  renderContext,
  repositoryDocumentationRequest,
  repositoryDocumentationResponse,
} from "./contract/protocol.ts";

export class ContextFailure extends Error {
  constructor(readonly reason: "configuration" | "mcp_error" | "invalid_response" | "too_large" | "sha_mismatch") {
    super(reason);
  }
}

export interface ContextPort {
  query(request: ContextRequest, signal: AbortSignal): Promise<Uint8Array | null>;
  repository?(
    request: { repository: string; commitSha: string; maxBytes: number },
    signal: AbortSignal,
  ): Promise<Uint8Array | null>;
  check(): Promise<string | null>;
}

const envelope = z.object({
  jsonrpc: z.literal("2.0"),
  id: z.literal(1),
  result: z.unknown().optional(),
  error: z.unknown().optional(),
});

export class ContextClient implements ContextPort {
  constructor(
    private readonly config: { url: string; timeout_ms: number; max_bytes: number },
    private readonly token: string | undefined,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  async query(input: ContextRequest, signal: AbortSignal): Promise<Uint8Array | null> {
    const request = contextRequest.parse(input);
    const result = await this.rpc(
      "tools/call",
      { name: CODEBASE_TOOL, arguments: request },
      signal,
      request.maxBytes + 4096,
    );
    const tool = z
      .object({ isError: z.boolean().optional(), structuredContent: z.unknown().optional() })
      .safeParse(result);
    if (!tool.success) throw new ContextFailure("invalid_response");
    if (tool.data.isError) throw new ContextFailure("mcp_error");
    const parsed = contextResponse.safeParse(tool.data.structuredContent);
    if (!parsed.success) throw new ContextFailure("invalid_response");
    if (parsed.data.commitSha !== request.commitSha) throw new ContextFailure("sha_mismatch");
    const data = new TextEncoder().encode(renderContext(parsed.data));
    if (data.byteLength > request.maxBytes) throw new ContextFailure("too_large");
    return parsed.data.files.length ? data : null;
  }

  async check(): Promise<string | null> {
    try {
      const payload = await this.rpc("tools/list", {}, AbortSignal.timeout(this.config.timeout_ms), 65_536);
      const names = z
        .object({
          tools: z.array(
            z.object({
              name: z.string(),
              inputSchema: z.object({ properties: z.record(z.string(), z.unknown()).optional() }).optional(),
            }),
          ),
        })
        .parse(payload).tools;
      const codebase = names.find(({ name }) => name === CODEBASE_TOOL);
      if (!codebase) return "get_codebase missing";
      // A server that lists its input schema must know the profile of the reader.
      if (codebase.inputSchema?.properties && !("profile" in codebase.inputSchema.properties))
        return "get_codebase has no profile argument";
      const toolNames = names.map(({ name }) => name);
      if (!toolNames.includes(DOCUMENTATION_TOOL)) return "get_documentation missing";
      return null;
    } catch (error) {
      return error instanceof ContextFailure && error.reason === "configuration"
        ? "configure context.url and the context secret"
        : "get_codebase unavailable";
    }
  }

  async repository(
    input: { repository: string; commitSha: string; maxBytes: number },
    signal: AbortSignal,
  ): Promise<Uint8Array | null> {
    const request = repositoryDocumentationRequest.parse(input);
    const result = await this.rpc(
      "tools/call",
      { name: DOCUMENTATION_TOOL, arguments: request },
      signal,
      request.maxBytes * 6 + 4096,
    );
    const tool = z
      .object({ isError: z.boolean().optional(), structuredContent: z.unknown().optional() })
      .safeParse(result);
    if (!tool.success) throw new ContextFailure("invalid_response");
    if (tool.data.isError) throw new ContextFailure("mcp_error");
    const parsed = repositoryDocumentationResponse.safeParse(tool.data.structuredContent);
    if (!parsed.success) throw new ContextFailure("invalid_response");
    if (parsed.data.commitSha !== request.commitSha || parsed.data.repository !== request.repository)
      throw new ContextFailure("sha_mismatch");
    const data = new TextEncoder().encode(parsed.data.markdown);
    if (data.byteLength > request.maxBytes) throw new ContextFailure("too_large");
    return data.byteLength ? data : null;
  }

  private async rpc(method: string, params: object, signal: AbortSignal, limit: number): Promise<unknown> {
    if (!this.config.url || !this.token) throw new ContextFailure("configuration");
    const response = await this.fetchImpl(this.config.url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${this.token}`,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      redirect: "error",
      signal,
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    if (!response.ok || !response.body) {
      await response.body?.cancel();
      throw new ContextFailure("mcp_error");
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder("utf-8", { fatal: true });
    let size = 0;
    let text = "";
    try {
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) break;
        size += chunk.value.byteLength;
        if (size > limit) throw new ContextFailure("too_large");
        text += decoder.decode(chunk.value, { stream: true });
      }
      const parsed = envelope.safeParse(JSON.parse(text + decoder.decode()));
      if (!parsed.success) throw new ContextFailure("invalid_response");
      if (parsed.data.error !== undefined) throw new ContextFailure("mcp_error");
      return parsed.data.result;
    } catch (error) {
      if (error instanceof SyntaxError || (error instanceof TypeError && !signal.aborted)) {
        throw new ContextFailure("invalid_response");
      }
      throw error;
    } finally {
      void reader.cancel().catch(() => {});
    }
  }
}
