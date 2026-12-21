/**
 * 改词模型桥：一个只监听 127.0.0.1 的小 HTTP 服务，说 Ollama 的那套少数几个接口
 * （/api/tags、/api/ps、/api/generate、/api/chat），把调用转给 WhaleLife 宿主的模型服务（ctx.llm.chat）。
 *
 * 这样 cover_zh.py 里原来的 Ollama 调用一行不用改：把 WHALELIFE_SING_OLLAMA 指到这里的地址即可，
 * 中文翻唱改词就走宿主里配置好的对话模型，不依赖本机 Ollama。勘 2026-12-22
 */
import { createServer } from "node:http";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";

export type HostModel = { id: string; name: string };

export type LlmBridge = {
  /** 等端口就绪后拿到 http://127.0.0.1:<port>（起不来时 reject）。 */
  url: () => Promise<string>;
  /** 宿主里可用的对话模型（callable 的）。 */
  models: () => HostModel[];
  close: () => void;
};

function chatChoices(ctx: any): any[] {
  try {
    const list = ctx?.models?.list?.("chat");
    return Array.isArray(list) ? list.filter((one: any) => one && one.callable !== false) : [];
  } catch {
    return [];
  }
}

export function hostChatModels(ctx: any): HostModel[] {
  return chatChoices(ctx).map((one: any) => ({
    id: String(one.id ?? one.model ?? one.name ?? ""),
    name: String(one.name ?? one.model ?? one.id ?? ""),
  })).filter((m) => m.id);
}

export function startLlmBridge(ctx: any, log?: (message: string) => void): LlmBridge {
  let ready: Promise<string>;
  let resolveReady: (url: string) => void;
  let rejectReady: (error: any) => void;
  ready = new Promise<string>((ok, bad) => {
    resolveReady = ok;
    rejectReady = bad;
  });

  const send = (res: any, code: number, body: any) => {
    if (res.writableEnded) return;
    res.writeHead(code, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify(body));
  };

  const readBody = (req: any): Promise<any> => new Promise((done) => {
    let raw = "";
    let size = 0;
    req.on("data", (chunk: any) => {
      size += chunk?.length ?? 0;
      if (size > 4 * 1024 * 1024) return;
      raw += chunk;
    });
    req.on("end", () => {
      try {
        const v = raw ? JSON.parse(raw) : {};
        done(v && typeof v === "object" ? v : {});
      } catch {
        done({});
      }
    });
    req.on("error", () => done({}));
  });

  const server: Server = createServer(async (req: any, res: any) => {
    try {
      const u = new URL(String(req.url || "/"), "http://127.0.0.1");
      if (req.method === "GET" && u.pathname === "/api/tags") {
        const models = chatChoices(ctx).map((one: any) => ({
          name: String(one.id ?? one.model ?? one.name ?? ""),
          model: String(one.id ?? one.model ?? one.name ?? ""),
          capabilities: ["chat"],
        })).filter((m: any) => m.name);
        send(res, 200, { models });
        return;
      }
      if (req.method === "GET" && u.pathname === "/api/ps") {
        // 宿主模型不归 Ollama 管，没有常驻可卸的 —— 返回空列表，脚本的 free_ollama 就什么都不做
        send(res, 200, { models: [] });
        return;
      }
      if (req.method === "POST" && (u.pathname === "/api/generate" || u.pathname === "/api/pull")) {
        send(res, 200, { response: "", status: "success", done: true });
        return;
      }
      if (req.method === "POST" && u.pathname === "/api/chat") {
        const body = await readBody(req);
        const choices = chatChoices(ctx);
        if (!choices.length) {
          send(res, 503, { error: "WhaleLife 宿主里没有可用的对话模型（模型服务里没配 chat 模型）" });
          return;
        }
        const wanted = String(body?.model ?? "").trim();
        const pick = (wanted && choices.find((one: any) =>
          [one.id, one.model, one.name].some((x: any) => String(x ?? "") === wanted))) || choices[0];
        const messages = Array.isArray(body?.messages) ? body.messages
          .filter((m: any) => m && typeof m.content === "string")
          .map((m: any) => ({ role: String(m.role || "user"), content: String(m.content) })) : [];
        if (!messages.length) {
          send(res, 400, { error: "messages 为空" });
          return;
        }
        const num = Math.round(Number(body?.options?.num_predict));
        const maxTokens = Number.isFinite(num) && num > 0 ? Math.min(16384, Math.max(256, num)) : 4096;
        const started = Date.now();
        const reply: any = await ctx.llm.chat({ model: pick.id, max_tokens: maxTokens, messages });
        const text = typeof reply?.text === "string" ? reply.text : "";
        if (!text.trim()) {
          send(res, 502, { error: "宿主模型返回空内容" });
          return;
        }
        log?.(`[voice-hub] 改词模型桥：${pick.id} 答完 ${messages.length} 条消息（${text.length} 字，${Date.now() - started}ms）`);
        send(res, 200, { model: pick.id, message: { role: "assistant", content: text }, done: true });
        return;
      }
      send(res, 404, { error: "not found" });
    } catch (error: any) {
      send(res, 500, { error: String(error?.message ?? error) });
    }
  });

  server.on("error", (error: any) => {
    rejectReady(error);
    log?.(`[voice-hub] 改词模型桥起不来：${error?.message ?? error}`);
  });
  server.listen(0, "127.0.0.1", () => {
    const addr = server.address() as AddressInfo;
    const url = `http://127.0.0.1:${addr.port}`;
    resolveReady(url);
    log?.(`[voice-hub] 改词模型桥已启动：${url}`);
  });

  return {
    url: () => ready,
    models: () => hostChatModels(ctx),
    close: () => {
      try { server.close(); } catch { /* 已经关了 */ }
    },
  };
}
