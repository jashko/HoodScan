import type { Config } from "./config.js";
import type { PaymentService } from "./payments.js";
import { Store } from "./store.js";
import type { Order, QuickCheckResult, SafetyReport, TrackedToken } from "./types.js";

const ADDR_RE = /0x[0-9a-fA-F]{40}/;

/** Zero-dependency Telegram integration: channel alerts + command bot (long polling). */
export class TelegramAlerts {
  private offset = 0;
  private stopped = false;

  constructor(
    private cfg: Config,
    private payments: PaymentService | null = null,
  ) {}

  enabled(): boolean {
    return Boolean(this.cfg.telegramToken);
  }
  channelEnabled(): boolean {
    return Boolean(this.cfg.telegramToken && this.cfg.telegramChannel);
  }

  private esc(s: string): string {
    return s.replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[c]!);
  }

  private verdictIcon(v?: string): string {
    return v === "GREEN" ? "🟢" : v === "YELLOW" ? "🟡" : v === "RED" ? "🔴" : v === "SCAM" ? "☠️" : "⚪️";
  }

  private reportLines(r: SafetyReport): string[] {
    const lines = r.checks
      .filter((c) => c.status === "fail")
      .map((c) => `⚠️ ${this.esc(c.detail)}`);
    lines.push(
      `Confidence: ${Math.round(r.confidence * 100)}% of checks returned data`,
    );
    return lines;
  }

  formatAlert(t: TrackedToken): string {
    const v = t.safety?.verdict ?? "?";
    const m = t.momentum;
    const lines = [
      `${this.verdictIcon(v)} <b>${this.esc(t.meta.symbol)}</b> — ${this.esc(t.meta.name)}`,
      `Verdict: <b>${v}</b> (score ${t.safety?.score ?? "?"}/100)`,
      `Quote: ${t.quote}${t.liquidityQuote != null ? ` | Liq: ${t.liquidityQuote.toFixed(2)} ${t.quote}` : ""}`,
      ...(m ? [`5m: ${m.buys5m}🟢/${m.sells5m}🔴 vol ${m.vol5m} | 1h Δ ${m.change1h ?? "?"}%`] : []),
      ...(t.safety ? this.reportLines(t.safety) : []),
      `<a href="${this.cfg.explorerUrl}/token/${t.meta.address}">Explorer</a> | <code>${t.meta.address}</code>`,
    ];
    return lines.join("\n");
  }

  formatQuick(q: QuickCheckResult): string {
    const lines = [
      `${this.verdictIcon(q.report.verdict)} <b>${this.esc(q.meta.symbol)}</b> — ${this.esc(q.meta.name)}`,
      `Verdict: <b>${q.report.verdict}</b> (score ${q.report.score}/100)`,
      `<i>${this.esc(q.note)}</i>`,
      ...this.reportLines(q.report),
      `<code>${q.meta.address}</code>`,
    ];
    return lines.join("\n");
  }

  private async api(method: string, body: Record<string, unknown>): Promise<any | null> {
    try {
      const res = await fetch(`https://api.telegram.org/bot${this.cfg.telegramToken}/${method}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(35_000),
      });
      if (!res.ok) {
        console.error(`[telegram] ${method} failed:`, await res.text());
        return null;
      }
      return await res.json();
    } catch (e) {
      console.error(`[telegram] ${method} error:`, (e as Error).message);
      return null;
    }
  }

  async send(chatId: string | number, text: string): Promise<void> {
    if (!this.enabled()) return;
    await this.api("sendMessage", {
      chat_id: chatId,
      text,
      parse_mode: "HTML",
      disable_web_page_preview: true,
    });
  }

  async postNewToken(t: TrackedToken): Promise<void> {
    if (!this.channelEnabled()) return;
    await this.send(this.cfg.telegramChannel!, this.formatAlert(t));
  }

  async postOrderPaid(o: Order): Promise<void> {
    if (!this.channelEnabled()) return;
    const label = o.product === "pro" ? "PRO subscription" : `${o.product} for ${o.tokenAddress}`;
    await this.send(this.cfg.telegramChannel!, `💰 Order paid: <b>${label}</b> (${o.amountHuman} ${o.currency})`);
  }

  /** Command bot: /check <addr>, /recent, /start — long polling via getUpdates. */
  async runCommands(
    store: Store,
    quickCheck: (address: string) => Promise<QuickCheckResult>,
  ): Promise<void> {
    if (!this.enabled()) return;
    console.log("[telegram] command bot polling started");
    while (!this.stopped) {
      const upd = await this.api("getUpdates", {
        offset: this.offset,
        timeout: 25,
        allowed_updates: ["message"],
      });
      const results: any[] = upd?.result ?? [];
      for (const u of results) {
        this.offset = Math.max(this.offset, u.update_id + 1);
        const msg = u.message;
        const text: string = msg?.text ?? "";
        const chat = msg?.chat?.id;
        if (!chat || !text.startsWith("/")) continue;

        if (text.startsWith("/start") || text.startsWith("/help")) {
          await this.send(
            chat,
            "HoodScan bot:\n/check &lt;address&gt; — scan any Robinhood Chain token\n/recent — last 5 indexed launches\n/pro — buy PRO (unlimited checks + API key)\n/order &lt;id&gt; — payment status",
          );
        } else if (text.startsWith("/pro")) {
          if (!this.payments?.enabled()) {
            await this.send(chat, "Payments are not configured yet.");
            continue;
          }
          try {
            const cur = /weth/i.test(text) ? "WETH" : "USDG";
            const o = this.payments.createOrder("pro", cur);
            await this.send(
              chat,
              [
                `<b>PRO — 30 days</b>`,
                `Send <b>EXACTLY ${o.amountHuman} ${o.currency}</b> on Robinhood Chain to:`,
                `<code>${o.payTo}</code>`,
                `The exact amount identifies your order. Then run /order ${o.id}`,
                `Order id: <code>${o.id}</code> (valid 24h)`,
              ].join("\n"),
            );
          } catch (e) {
            await this.send(chat, `Order failed: ${this.esc((e as Error).message)}`);
          }
        } else if (text.startsWith("/order")) {
          const id = text.split(/\s+/)[1];
          const o = id ? store.getOrder(id) : undefined;
          if (!o) {
            await this.send(chat, "Unknown order id.");
          } else if (o.status === "paid") {
            await this.send(
              chat,
              `✅ Paid.${o.apiKey ? `\nYour API key: <code>${o.apiKey}</code>\nUse header X-API-Key.` : ""}${o.product !== "pro" ? `\n${o.product} is active for your token.` : ""}`,
            );
          } else {
            await this.send(chat, `Status: <b>${o.status}</b> — send EXACTLY ${o.amountHuman} ${o.currency} to <code>${o.payTo}</code>`);
          }
        } else if (text.startsWith("/recent")) {
          const items = store.allTokens().slice(0, 5);
          await this.send(
            chat,
            items.length
              ? items
                  .map(
                    (t) =>
                      `${this.verdictIcon(t.safety?.verdict)} <b>${this.esc(t.meta.symbol)}</b> ${t.safety?.score ?? "?"}/100 — <code>${t.meta.address}</code>`,
                  )
                  .join("\n")
              : "Index is empty — warming up.",
          );
        } else if (text.startsWith("/check")) {
          const m = text.match(ADDR_RE);
          if (!m) {
            await this.send(chat, "Usage: /check 0x… (token address)");
            continue;
          }
          const addr = m[0].toLowerCase();
          const known = store.getToken(addr);
          if (known) {
            await this.send(chat, this.formatAlert(known));
          } else {
            try {
              await this.send(chat, this.formatQuick(await quickCheck(addr)));
            } catch (e) {
              await this.send(chat, `Check failed: ${this.esc((e as Error).message)}`);
            }
          }
        }
      }
      if (!results.length) await new Promise((r) => setTimeout(r, 1000));
    }
  }

  stop(): void {
    this.stopped = true;
  }
}
