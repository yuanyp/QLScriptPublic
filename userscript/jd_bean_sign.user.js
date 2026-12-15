// ==UserScript==
// @name         京东京豆自动签到（顶栏签到胶囊版）
// @namespace    yuanyp
// @version      2.4.0
// @description  在京东 PC 页面顶栏找到签到胶囊（jdmcc-signin_pill），自动点击完成京豆签到；弹窗读结果后自动关闭；签到完成后自动刷新页面（F5）刷新京豆余额显示；守望模式定期自检；全程输出 [京豆签到] 前缀日志到控制台。纯 DOM 点击，不调私有接口、不读取/外发任何 cookie 与凭证。
// @author       yuanyp
// @match        *://*.jd.com/*
// @run-at       document-idle
// @grant        GM_setValue
// @grant        GM_getValue
// @grant        GM_registerMenuCommand
// ==/UserScript==

(function () {
    'use strict';

    // ============ 配置 ============
    const PILL_SELECTOR = '.jdmcc-signin_pill';        // 顶栏签到胶囊
    const SIGN_STATE = 'state_just_signed';            // 实测：此状态下点击胶囊即触发签到
    const DRAWER_BODY = '.pc-component-drawer-body';   // 签到中心抽屉
    const DRAWER_CLOSE = '.bean-sign-in-drawer__close';// 抽屉关闭按钮
    const SIGN_RESULT_BTN = '.sign-in-panel__action';  // 抽屉里"领取/已领取"按钮
    const RESULT_DESC = '.inline-bean-sign-toast__desc'; // 结果提示（获得X京豆）
    const POLL_MS = 800;                               // 顶栏是异步加载的，轮询等它出现
    const MAX_WAIT_MS = 30000;
    const WATCH_CHECK_MS = 15 * 60 * 1000;             // 守望模式：每 15 分钟自检一次
    const MIN_RETRY_GAP_MS = 30 * 60 * 1000;           // 自动模式两次点击至少隔 30 分钟

    const K_DAY = 'jd_bean_sign_last_day';
    const K_AUTO = 'jd_bean_sign_auto';

    // 每次取当天日期（不用常量，防止标签页跨天常驻后日期过期）
    function todayStr() {
        const d = new Date();
        return d.getFullYear() + '-' + (d.getMonth() + 1) + '-' + d.getDate();
    }

    let lastAttempt = 0;

    // ============ 日志 ============
    const TAG = '%c[京豆签到]';
    const TAG_STYLE = 'color:#e1251b;font-weight:bold';
    function log(...args) {
        try { console.log(TAG, TAG_STYLE, new Date().toLocaleTimeString('zh-CN'), ...args); } catch (e) {}
    }

    // ============ 工具 ============
    function toast(msg, ms) {
        try {
            const old = document.getElementById('jd-bean-sign-toast');
            if (old) old.remove();
            const el = document.createElement('div');
            el.id = 'jd-bean-sign-toast';
            el.textContent = '🫘 ' + msg;
            el.style.cssText = [
                'position:fixed', 'top:12px', 'right:16px',
                'z-index:999999', 'background:rgba(0,0,0,.78)', 'color:#fff',
                'padding:10px 16px', 'border-radius:8px', 'font-size:14px',
                'max-width:80vw', 'text-align:center', 'pointer-events:none',
                'box-shadow:0 2px 10px rgba(0,0,0,.3)'
            ].join(';');
            (document.body || document.documentElement).appendChild(el);
            setTimeout(() => el.remove(), ms || 3500);
        } catch (e) { /* 忽略 */ }
    }

    // 模拟完整鼠标事件序列（兼容框架事件绑定）
    function fireClick(el) {
        const opts = { bubbles: true, cancelable: true, view: window };
        try { el.dispatchEvent(new PointerEvent('pointerdown', opts)); } catch (e) {}
        try { el.dispatchEvent(new MouseEvent('mousedown', opts)); } catch (e) {}
        try { el.dispatchEvent(new PointerEvent('pointerup', opts)); } catch (e) {}
        try { el.dispatchEvent(new MouseEvent('mouseup', opts)); } catch (e) {}
        try { el.dispatchEvent(new MouseEvent('click', opts)); } catch (e) {}
        try { el.click(); } catch (e) {}
    }

    function findPill(needSignState) {
        if (needSignState) {
            const el = document.querySelector(PILL_SELECTOR + '.' + SIGN_STATE);
            if (el) return el;
        }
        return document.querySelector(PILL_SELECTOR);
    }

    function waitFor(fn, timeout) {
        return new Promise(resolve => {
            const t0 = Date.now();
            const timer = setInterval(() => {
                const v = fn();
                if (v) { clearInterval(timer); resolve(v); }
                else if (Date.now() - t0 > timeout) { clearInterval(timer); resolve(null); }
            }, POLL_MS);
        });
    }

    const sleep = ms => new Promise(r => setTimeout(r, ms));

    // 抽屉里是否显示"已领取"（今日已签）
    function drawerSigned() {
        const btn = document.querySelector(SIGN_RESULT_BTN);
        return !!(btn && (btn.disabled ||
            btn.classList.contains('sign-in-panel__action--signed') ||
            /已领取|已签到/.test(btn.textContent || '')));
    }

    // ============ 签到后自动刷新页面（F5） ============
    // sessionStorage 按天记账：同一天同一标签页只刷一次，
    // 防止"未确认 → 刷新 → 再试 → 再刷新"的循环
    function reloadOnce() {
        try {
            const key = 'jd_bean_sign_reloaded';
            if ((sessionStorage.getItem(key) || '') === todayStr()) {
                log('本页今天已刷新过一次，跳过重复刷新');
                return;
            }
            sessionStorage.setItem(key, todayStr());
            log('签到流程结束，3 秒后自动刷新页面（等效 F5）');
            toast('签到完成，3 秒后自动刷新页面', 3000);
            setTimeout(() => { try { location.reload(); } catch (e) {} }, 3000);
        } catch (e) { log('自动刷新异常：', e); }
    }

    // ============ 主流程 ============
    async function doSign(manual) {
        // 自动模式：两次点击至少间隔 MIN_RETRY_GAP_MS（守望模式防频繁）；手动不限制
        if (!manual && Date.now() - lastAttempt < MIN_RETRY_GAP_MS) return;
        lastAttempt = Date.now();

        const pill = await waitFor(
            manual ? () => findPill(true) || findPill(false)   // 手动：任何状态都点
                   : () => findPill(true),                     // 自动：只在可签状态点
            MAX_WAIT_MS
        );

        if (!pill) {
            log('未找到' + (manual ? '' : '可签状态的') + '顶栏签到胶囊（等了 ' + MAX_WAIT_MS / 1000 + ' 秒）');
            if (manual) toast('未找到顶栏签到胶囊（当前页面可能没有 jdmcc 组件）', 5000);
            return;
        }

        log('找到胶囊，准备点击：', pill.className, '文案：' + (pill.textContent || '').trim());
        fireClick(pill);
        const label = (pill.textContent || '').replace(/\s+/g, '');
        toast('已点击签到胶囊：' + (label || 'jdmcc-signin_pill'), 3000);

        // ---- 等待签到中心抽屉弹出 ----
        const drawer = await waitFor(() => document.querySelector(DRAWER_BODY), 15000);
        if (!drawer) {
            log('点击后 15 秒内未检测到签到抽屉，结束本次流程');
            return;
        }
        log('签到抽屉已弹出');

        // ---- 读取签到结果 ----
        await sleep(1500); // 等结果渲染
        const desc = document.querySelector(RESULT_DESC);
        const signed = drawerSigned();
        if (signed) GM_setValue(K_DAY, todayStr());
        const descText = desc ? (desc.textContent || '').replace(/\s+/g, '') : '';
        log('签到结果判定：', signed ? '已签' : '未确认', '提示文案：' + (descText || '（无）'));
        toast(signed
            ? '✅ ' + (descText || '今日已签到/已领取')
            : '签到弹窗已打开，但未确认到"已领取"，请人工看一眼',
            6000);

        // ---- 自动关闭抽屉 ----
        await sleep(2000); // 留 2 秒看结果，再关
        const closeBtn = document.querySelector(DRAWER_CLOSE);
        if (closeBtn) {
            log('点击关闭按钮，收起抽屉');
            fireClick(closeBtn);
            toast('签到弹窗已自动关闭', 2000);
        } else {
            log('未找到抽屉关闭按钮（' + DRAWER_CLOSE + '）');
        }

        // ---- 签到流程结束，自动刷新页面（F5） ----
        reloadOnce();
    }

    // ============ 自动触发 + 守望模式 ============
    function autoRun() {
        if (window.top !== window.self) {
            log('iframe 内不运行，跳过');
            return;
        }
        if (!GM_getValue(K_AUTO, true)) {
            log('自动签到开关是关的，不启动');
            return;
        }
        log('脚本启动 v2.4.0，页面：' + location.href, '今日已签记录：' + (GM_getValue(K_DAY, '') || '（无）'));

        // 页面刚打开先试一次
        setTimeout(() => {
            if (GM_getValue(K_DAY, '') === todayStr()) {
                log('今天已签过（' + todayStr() + '），跳过本次');
                return;
            }
            log('首次自检：尝试签到…');
            doSign(false);
        }, 3000);

        // 守望模式：标签页常驻不关时，每 15 分钟自检一次，没签就补点
        setInterval(() => {
            if (GM_getValue(K_DAY, '') === todayStr()) {
                log('守望自检：今天已签，跳过');
                return;
            }
            log('守望自检：今天还没签，尝试签到…');
            doSign(false);
        }, WATCH_CHECK_MS);
    }

    // 点完后监控：胶囊文案或抽屉按钮出现"已领取/已签/刚签"就记录当天
    function markDoneIfVisible() {
        if (drawerSigned()) {
            log('检测到抽屉显示"已领取"，记录当天');
            GM_setValue(K_DAY, todayStr());
            return;
        }
        const pill = document.querySelector(PILL_SELECTOR);
        if (pill && /已签|刚签/.test(pill.textContent || '')) {
            log('检测到胶囊显示已签状态，记录当天');
            GM_setValue(K_DAY, todayStr());
        }
    }

    // ============ 油猴菜单 ============
    GM_registerMenuCommand('手动签到一次（强制点击胶囊）', () => doSign(true));
    GM_registerMenuCommand('切换自动签到（当前：' + (GM_getValue(K_AUTO, true) ? '开' : '关') + '）', () => {
        const next = !GM_getValue(K_AUTO, true);
        GM_setValue(K_AUTO, next);
        toast('自动签到已' + (next ? '开启' : '关闭'));
    });
    GM_registerMenuCommand('清除今日已签记录', () => {
        GM_setValue(K_DAY, '');
        toast('已清除，下次打开京东页面将重新尝试');
    });
    GM_registerMenuCommand('输出诊断信息到控制台（F12 查看）', () => {
        const pill = document.querySelector(PILL_SELECTOR);
        log('==== 诊断开始 ====');
        log('页面：' + location.href);
        log('当前日期：' + todayStr());
        log('今日已签记录：' + (GM_getValue(K_DAY, '') || '（无）'));
        log('自动签到开关：' + (GM_getValue(K_AUTO, true) ? '开' : '关'));
        log('顶栏胶囊：' + (pill ? (pill.className + '，文案：' + (pill.textContent || '').trim()) : '未找到'));
        log('签到抽屉：' + (document.querySelector(DRAWER_BODY) ? '已打开' : '未打开'));
        log('==== 诊断结束 ====');
        toast('诊断信息已输出，按 F12 看 Console', 4000);
    });

    autoRun();
    setInterval(markDoneIfVisible, 3000);
})();
