const path = require("node:path");
/**
 * Ximalaya publish connector — creator-center cookie session.
 * 喜马拉雅创作者平台接口需要 Cookie 登录态与请求签名/风控参数，
 * 此处仅实现可直接以 Cookie 携带的路径，上传与发布接口以
 * TODO(platform-verify) 标注：上线前需用真机抓包校准。
 */
const { statSync, readFileSync } = require("node:fs");
const { assertCredentials, readJson } = require("../_shared/connectors.cjs");

const manifest = JSON.parse(readFileSync(path.join(__dirname, "manifest.json"), "utf8"));
const UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36";
const ORIGIN = "https://www.ximalaya.com";

module.exports = {
  manifest: () => manifest,
  adapters: async (ctx) => {
    const creds = () => {
      const c = { ...ctx.credentials };
      assertCredentials(c, ["cookie"]);
      if (!/1&_token=/.test(c.cookie)) {
        throw new Error("Cookie 中缺少 1&_token 字段，请从 ximalaya.com 浏览器复制完整登录 Cookie");
      }
      return c;
    };
    const headers = () => ({
      Cookie: creds().cookie,
      "User-Agent": UA,
      Origin: ORIGIN,
      Referer: `${ORIGIN}/creator/upload/sound`,
    });

    const adapter = {
      id: "publish-ximalaya",
      label: "喜马拉雅",
      platform: "ximalaya",
      auth: "cookie",

      /* TODO(platform-verify): 用户信息接口路径与返回结构以抓包为准 */
      async validateCredentials() {
        try {
          const resp = await ctx.http.fetch(`${ORIGIN}/revision/user/basicInfo`, { headers: headers() });
          const j = await readJson(resp, "校验喜马拉雅登录态");
          const info = j?.data?.userInfo ?? j?.data ?? j;
          if (!info || j?.ret === 0 || (!info.nickname && !info.uid)) {
            return { ok: false, message: "Cookie 已失效，请重新从 ximalaya.com 复制登录 Cookie" };
          }
          return { ok: true, account: info.nickname ?? `喜马拉雅用户 ${String(info.uid ?? "")}`.trim() };
        } catch (err) {
          return { ok: false, message: String(err?.message ?? err) };
        }
      },

      async publish(request) {
        const c = creds();
        const size = statSync(request.videoPath).size;
        if (size > 500 * 1024 * 1024) throw new Error("喜马拉雅单个音频/视频上传上限约 500MB，请压缩后重试");
        const buf = readFileSync(request.videoPath);
        const ext = path.extname(request.videoPath).toLowerCase();
        const mime = ext === ".mp3" ? "audio/mpeg" : ext === ".wav" ? "audio/wav" : ext === ".m4a" ? "audio/mp4" : "video/mp4";
        const uploadName = `openreel${ext || ".mp3"}`;

        /* TODO(platform-verify): 声音上传先换 upload_id/token 再分片 PUT 的正式流程以抓包为准；
           此处按 multipart 直传占位。 */
        const form = new FormData();
        form.append("file", new Blob([buf], { type: mime }), uploadName);
        form.append("title", request.title.slice(0, 60));
        form.append("fileName", uploadName);
        const up = await ctx.http.fetch(`${ORIGIN}/revision/upload/sound`, {
          method: "POST",
          headers: headers(),
          body: form,
        });
        const uj = await readJson(up, "上传喜马拉雅声音");
        const uploadId = uj?.data?.uploadId ?? uj?.data?.soundId ?? uj?.data?.fileId;
        if (!uploadId) throw new Error(`喜马拉雅上传未返回 uploadId: ${JSON.stringify(uj).slice(0, 300)}`);

        const albumId = String(c.albumId ?? "").trim();
        const privacyMap = { public: 1, unlisted: 1, private: 0, draft: 0 };
        /* TODO(platform-verify): 创建声音/入库专辑接口路径与字段（is_draft / albumId / 定时发布）以抓包为准 */
        const create = await ctx.http.fetch(`${ORIGIN}/revision/sound/create`, {
          method: "POST",
          headers: { ...headers(), "Content-Type": "application/json" },
          body: JSON.stringify({
            uploadId,
            title: request.title.slice(0, 60),
            description: (request.description ?? "").slice(0, 2000),
            albumId: albumId || undefined,
            isDraft: request.privacy === "draft" || !albumId,
            isPublic: privacyMap[request.privacy ?? "public"] ?? 1,
            tags: (request.tags ?? []).slice(0, 10),
            publishTime: request.startTimeISO ?? null,
          }),
        });
        const cj = await readJson(create, "发布喜马拉雅声音");
        if (cj?.ret !== undefined && cj.ret !== 0) {
          throw new Error(`喜马拉雅发布失败: ${JSON.stringify(cj).slice(0, 300)}`);
        }
        const trackId = cj?.data?.trackId ?? cj?.data?.soundId ?? cj?.data?.id ?? uploadId;
        return {
          platformPostId: String(trackId),
          url: cj?.data?.trackId || cj?.data?.soundId ? `${ORIGIN}/sound/${cj.data.trackId ?? cj.data.soundId}` : undefined,
          state: albumId ? "published" : "processing",
          message: albumId ? undefined : "未设置 albumId，声音已保存为草稿，请在创作者平台选择专辑后发布",
          raw: cj,
        };
      },

      async status(result) {
        // TODO(platform-verify): 声音状态查询接口需真机抓包确认
        return {
          platformPostId: result.platformPostId,
          state: "processing",
          message: `喜马拉雅声音已提交（${result.platformPostId}），请在创作者平台确认发布状态`,
        };
      },
    };

    void headers;
    return { publish: adapter };
  },
};
