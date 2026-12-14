/*
华住会 - 签到/查询
cron: 35 8 * * *

变量名：huazhu
变量值：
  1. wx_server 中保存的 openid，多账号用 & 或换行分隔
  2. openid#sId，可直接复用 sId/crossAuth
  3. JSON：{"openid":"...","sId":"...","remark":"..."}

依赖变量：wx_server_url、wx_auth
*/

const { Env } = require("../tools/env.js");
const $ = new Env("华住会");
const axios = require("axios");

const ckName = "huazhu";
const MINI_APP_ID = "wx286efc12868f2559";
const PACKAGE_VERSION = "580";
const WX_SERVER_URL = (process.env.wx_server_url || "http://192.168.31.196:8787").replace(/\/$/, "");
const WX_AUTH = process.env.wx_auth || "";
const LOGIN_BASE = "https://hweb-minilogin.huazhu.com/api";
const PERSONAL_BASE = "https://hweb-personalcenter.huazhu.com";
const SIGN_BASE = "https://appgw.huazhu.com";

function splitAccounts(value = "") {
  return String(value)
    .split(/\n|&/)
    .map((item) => item.trim())
    .filter(Boolean);
}

function short(value, max = 500) {
  if (value === undefined || value === null) return "";
  const text = typeof value === "string" ? value : JSON.stringify(value);
  return text.length > max ? `${text.slice(0, max)}...` : text;
}

function mask(value = "") {
  value = String(value || "");
  if (!value) return "";
  if (value.length <= 12) return `${value.slice(0, 3)}***`;
  return `${value.slice(0, 6)}***${value.slice(-6)}`;
}

function parseAccount(raw = "") {
  const text = String(raw || "").trim();
  if (!text) return {};

  if (text.startsWith("{")) {
    const data = JSON.parse(text);
    return {
      openid: data.openid || data.openId || "",
      sId: data.sId || data.sid || data.crossAuth || data.token || "",
      remark: data.remark || data.name || "",
    };
  }

  const [openid, sId, remark] = text.split("#").map((item) => item.trim());
  if (!sId && /^[0-9a-f]{32,}\d*$/i.test(openid) && !/^o[A-Za-z0-9_-]{20,}$/.test(openid)) {
    return { openid: "", sId: openid, remark: "" };
  }
  return { openid, sId, remark };
}

async function request(options) {
  const res = await axios.request({
    timeout: 25000,
    validateStatus: () => true,
    ...options,
    headers: {
      "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 MicroMessenger MiniProgramEnv/Windows",
      Accept: "application/json, text/plain, */*",
      ...(options.headers || {}),
    },
  });
  return { status: res.status, data: res.data, headers: res.headers || {} };
}

async function getWxCode(openid) {
  if (!WX_AUTH) throw new Error("未配置 wx_auth，无法从 wx_server 获取 code");
  const { status, data } = await request({
    method: "POST",
    url: `${WX_SERVER_URL}/wx/code`,
    headers: {
      auth: WX_AUTH,
      Authorization: WX_AUTH ? `Bearer ${WX_AUTH}` : undefined,
      "Content-Type": "application/json",
    },
    // 兼容 smallcat({appid,openid}) 与 yyb-go({app_id,ref}) 两种取码服务
    data: { appid: MINI_APP_ID, openid, app_id: MINI_APP_ID, ref: openid },
  });
  const code = data?.data?.code || data?.data?.result?.code || data?.result?.code || data?.code;
  if (status !== 200 || !code) throw new Error(`获取 code 失败 HTTP ${status}: ${short(data)}`);
  return code;
}

function wxHeaders(sId = "") {
  return {
    "Content-Type": "application/json",
    "Client-Platform": "WX-MP",
    version: "",
    sId,
    Referer: `https://servicewechat.com/${MINI_APP_ID}/${PACKAGE_VERSION}/page-frame.html`,
  };
}

function signHeaders(sId = "") {
  // 对照真实客户端抓包(2026-12-14 PC微信)还原: 完整XWEB UA、Cookie userToken鉴权、Sec-Fetch族
  const h = {
    "Content-Type": "application/json;charset=UTF-8",
    "User-Agent":
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/150.0.0.0 Safari/537.36 MicroMessenger/7.0.20.1781(0x6700143B) NetType/WIFI MiniProgramEnv/Windows WindowsWechat/WMPF WindowsWechat(0x63090a13) UnifiedPCWindowsWechat(0xf2542035) XWEB/26514 miniProgram/wx286efc12868f2559",
    Accept: "application/json, text/plain, */*",
    "Client-Platform": "WX-MP",
    Origin: "https://cdn.huazhu.com",
    "Sec-Fetch-Site": "same-site",
    "Sec-Fetch-Mode": "cors",
    "Sec-Fetch-Dest": "empty",
    Referer: "https://cdn.huazhu.com/",
    "Accept-Language": "zh-CN,zh;q=0.9",
  };
  if (sId) h.Cookie = `userToken=${sId}`;
  return h;
}

function ok(data) {
  return String(data?.businessCode) === "1000" || Number(data?.code) === 200;
}

class Huazhu {
  constructor(rawAccount, index) {
    this.index = index;
    this.account = parseAccount(rawAccount);
    this.sId = this.account.sId || "";
    this.memberId = "";
  }

  log(message) {
    $.log(`账号[${this.index}]${this.account.remark ? `[${this.account.remark}]` : ""} ${message}`);
  }

  async login() {
    if (this.sId) {
      this.log(`使用已有 sId: ${mask(this.sId)}`);
      return;
    }
    if (!this.account.openid) throw new Error("账号格式错误，请配置 wx_server 中的 openid 或直接配置 sId");

    const code = await getWxCode(this.account.openid);
    const { status, data } = await request({
      method: "POST",
      url: `${LOGIN_BASE}/applet/authCheck?code=${encodeURIComponent(code)}`,
      headers: wxHeaders(""),
      data: {},
    });
    if (status !== 200 || !ok(data) || !data?.Result) throw new Error(`登录失败 HTTP ${status}: ${short(data)}`);

    this.sId = data?.Extend?.crossAuth || data?.Data || "";
    this.memberId = data?.Extend?.memberId || "";
    if (!this.sId) throw new Error(`登录响应缺少 sId: ${short(data)}`);
    this.log(`登录成功 memberId=${this.memberId || "-"} sId=${mask(this.sId)}`);
  }

  async queryMember() {
    const { status, data } = await request({
      method: "POST",
      url: `${PERSONAL_BASE}/personalCenter/rightAndInterest/getBriefInfo`,
      headers: wxHeaders(this.sId),
      data: {},
    });
    if (status !== 200 || !ok(data)) throw new Error(`会员查询失败 HTTP ${status}: ${short(data)}`);

    const basic = data?.content?.basicInfo || {};
    const level = data?.content?.standardLevelInfo || {};
    this.memberId = basic.memberId || this.memberId;
    this.log(
      `会员信息: ${basic.name || basic.mobile || "-"}，等级: ${basic.memberLevelText || level.levelText || "-"}，积分: ${
        basic.point ?? "-"
      }，30天到期积分: ${basic.expireDay30Point ?? 0}，升级: ${level.upgradeText || "-"}`
    );
    return data;
  }

  async querySignHeader() {
    const { status, data } = await request({
      method: "GET",
      url: `${SIGN_BASE}/game/sign_header`,
      headers: signHeaders(this.sId),
    });
    if (status !== 200 || !ok(data)) throw new Error(`签到查询失败 HTTP ${status}: ${short(data)}`);

    const info = data?.content || {};
    this.log(
      `签到信息: 今日${info.signToday ? "已签" : "未签"}，签到积分: ${info.point ?? "-"}，会员积分: ${
        info.memberPoint ?? "-"
      }，年签到: ${info.yearSignInCount ?? "-"}，下个奖励: ${info.nextAwardName || "-"}`
    );
    return info;
  }

  async sign() {
    const before = await this.querySignHeader();
    if (before.signToday) {
      this.log("签到结果: 今日已签到");
      return before;
    }

    // 华住签到接口偶发 HTTP 429 限流（businessCode 99999 "try again later"），
    // 登录与查询均正常、同日稍后可恢复，属间歇性限流而非封禁 → 退避重试
    const backoffs = [30, 60, 120]; // 重试前等待秒数
    let lastErr = "";
    for (let attempt = 0; attempt <= backoffs.length; attempt++) {
      if (attempt > 0) {
        const s = backoffs[attempt - 1];
        this.log(`签到被限流(HTTP 429)，等待 ${s} 秒后重试(第${attempt}/${backoffs.length}次)...`);
        await $.wait(s * 1000, s * 1000 + 3000);
      }
      const params = { date: Math.floor(Date.now() / 1000) };
      const deviceToken = process.env.huazhu_dt || ""; // 设备令牌,来自环境变量,不硬编码进仓库
      if (deviceToken) params.deviceToken = deviceToken;
      const { status, data } = await request({
        method: "GET",
        url: `${SIGN_BASE}/game/sign_in`,
        params,
        headers: signHeaders(this.sId),
      });

      if (ok(data)) {
        const content = data?.content || {};
        this.log(
          `签到结果: 成功，获得 ${content.point ?? "-"} 积分，活跃值 ${content.activityPoints ?? "-"}，年签到 ${
            content.yearSignInCount ?? "-"
          }`
        );
        return this.querySignHeader();
      }

      if (String(data?.businessCode) === "5010") {
        this.log("签到结果: 今日已签到");
        return this.querySignHeader();
      }

      lastErr = `签到失败 HTTP ${status}: ${short(data)}`;
      const rateLimited = status === 429 || Number(data?.code) === 429;
      if (!rateLimited) throw new Error(lastErr);
    }
    throw new Error(`${lastErr}（已重试${backoffs.length}次仍被限流）`);
  }

  async run() {
    try {
      this.log("开始执行");
      await $.wait(1000, 15000); // 模拟真人打开小程序的前摇
      await this.login();
      await $.wait(3000, 12000); // 登录后浏览会员页的间隔
      await this.queryMember();
      await $.wait(2000, 9000);
      await this.sign();
      await $.wait(3000, 12000);
      await this.queryMember();
    } catch (e) {
      this.log(`执行失败: ${e.message || e}`);
    }
  }
}

async function main() {
  $.checkEnv(ckName);
  const accounts = $.userList && $.userList.length ? $.userList : splitAccounts(process.env[ckName]);
  if (!accounts.length) {
    $.log(`未找到变量 ${ckName}`);
    return;
  }
  for (let i = 0; i < accounts.length; i++) {
    await new Huazhu(accounts[i], i + 1).run();
    if (i < accounts.length - 1) await $.wait(1500, 3000);
  }
}

main()
  .catch((e) => $.log(`脚本异常: ${e.message || e}`))
  .finally(() => $.done());
