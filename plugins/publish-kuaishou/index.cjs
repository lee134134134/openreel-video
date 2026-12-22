const path = require("node:path");
/**
 * Kuaishou publish connector — creator-platform cookie session.
 * 快手创作服务平台 Web 接口使用 Cookie 登录态 + 请求签名/风控参数，
 * 这里仅实现可直接以 Cookie 携带的路径，涉及签名与上传票据的步骤以
 * TODO(platform-verify) 标注：上线前需以真机抓包/网关代理校准。
 */
const { statSync, readFileSync } = require("node:fs");
const { assertCredentials, readJson } = require("../_shared/connectors.cjs");

const manifest = JSON.parse(readFileSync(path.join(__dirname, "manifest.json"), "utf8"));
const UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36";
const ORIGIN = "https://cp.kuaishou.com";

module.exports = {
  manifest: () => manifest,
  adapters: async (ctx) => {
    const creds = () => {
      const c = { ...ctx.credentials };
      assertCredentials(c, ["cookie"]);
      if (!/userId=/.test(c.cookie) || !/passToken=/.test(c.cookie)) {
        throw new Error("Cookie 中缺少 userId 或 passToken 字段，请从 cp.kuaishou.com 浏览器复制完整登录 Cookie");
      }
      return c;
    };
    const headers = () => ({
      Cookie: creds().cookie,
      "User-Agent": UA,
      Origin: ORIGIN,
      Referer: `${ORIGIN}/platform/publish/video`,
    });

    const adapter = {
      id: "publish-kuaishou",
      label: "快手",
      platform: "kuaishou",
      auth: "cookie",

      /* TODO(platform-verify): 创作者用户信息接口路径与风控头需真机抓包确认 */
      async validateCredentials() {
        try {
          const resp = await ctx.http.fetch(`${ORIGIN}/rest/cp/works/user/info`, { headers: headers() });
          const j = await readJson(resp, "校验快手登录态");
          const data = j?.data ?? j;
          if (j?.result === 109 || j?.code === 109 || (!data?.userId && !data?.userName && !data?.name)) {
            return { ok: false, message: "Cookie 已失效，请重新从 cp.kuaishou.com 复制登录 Cookie" };
          }
          return { ok: true, account: data?.userName ?? data?.name ?? `快手用户 ${String(data?.userId ?? "")}`.trim() };
        } catch (err) {
          return { ok: false, message: String(err?.message ?? err) };
        }
      },

      async publish(request) {
        const c = creds();
        const size = statSync(request.videoPath).size;
        if (size > 8 * 1024 * 1024 * 1024) throw new Error("快手单文件上传上限 8GB，请压缩后重试");
        const buf = readFileSync(request.videoPath);

        /* TODO(platform-verify): 快手视频上传通常分 start → part → finish 三步换上传凭证；
           此处按 multipart 直传占位，正式接入时应替换为最新抓包路径。 */
        const form = new FormData();
        form.append("file", new Blob([buf], { type: "video/mp4" }), "openreel.mp4");
        form.append("fileName", path.basename(request.videoPath));
        form.append("fileSize", String(size));
        const up = await ctx.http.fetch(`${ORIGIN}/rest/cp/works/v2/video/pc/upload`, {
          method: "POST",
          headers: headers(),
          body: form,
        });
        const uj = await readJson(up, "上传快手视频");
        const uploadToken = uj?.data?.uploadToken ?? uj?.data?.token ?? uj?.data?.videoId;
        if (!uploadToken) throw new Error(`快手上传未返回上传凭证: ${JSON.stringify(uj).slice(0, 300)}`);

        const caption = `${request.title}${request.description ? `\n${request.description}` : ""}`.slice(0, 2000);
        const privacyMap = { public: 1, unlisted: 1, private: 2, draft: 3 };
        /* TODO(platform-verify): 发布接口字段（caption / cover / privacy / 定时发布时间）以抓包为准 */
        const create = await ctx.http.fetch(`${ORIGIN}/rest/cp/works/v2/video/pc/publish`, {
          method: "POST",
          headers: { ...headers(), "Content-Type": "application/json" },
          body: JSON.stringify({
            uploadToken,
            caption,
            privacy: privacyMap[request.privacy ?? "public"] ?? 1,
            publishTime: request.startTimeISO ?? null,
            tags: (request.tags ?? []).slice(0, 10),
          }),
        });
        const cj = await readJson(create, "发布快手作品");
        if (cj?.result && cj.result !== 1 && cj?.code && cj.code !== 0) {
          throw new Error(`快手发布失败: ${JSON.stringify(cj).slice(0, 300)}`);
        }
        const photoId = cj?.data?.photoId ?? cj?.data?.workId ?? uploadToken;
        return {
          platformPostId: String(photoId),
          url: cj?.data?.photoId ? `${ORIGIN}/platform/publish/video?photoId=${encodeURIComponent(cj.data.photoId)}` : undefined,
          state: "published",
          raw: cj,
        };
      },

      async status(result) {
        // TODO(platform-verify): 快手作品状态查询接口需真机抓包确认，暂返回处理态
        return {
          platformPostId: result.platformPostId,
          state: "processing",
          message: `快手作品已提交（${result.platformPostId}），请在创作服务平台确认发布状态`,
        };
      },
    };

    return { publish: adapter };
  },
};
