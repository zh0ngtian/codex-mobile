import { useEffect, useState } from "react";
import { mobileLogAvailable, requestMobileLog, type LogState } from "../../diagnostics/mobile-log";
import { t } from "../../i18n";

export function DiagnosticLogSettings() {
  return mobileLogAvailable() ? <DiagnosticLogForm /> : null;
}

function DiagnosticLogForm() {
  const [state, setState] = useState<LogState>();
  const [day, setDay] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    let active = true;
    void requestMobileLog({ action: "state" }).then(next => {
      if (active) setState(next);
    }).catch(() => {
      if (active) setError(t("无法读取诊断日志"));
    });
    return () => { active = false; };
  }, []);

  const selected = state?.days.includes(day) ? day : state?.days[0] ?? "";
  async function run(request: { action: "enable"; enabled: boolean } | { action: "export"; day: string }) {
    setBusy(true);
    setError("");
    try {
      const next = await requestMobileLog(request);
      if (next) setState(next);
    } catch {
      setError(t(request.action === "enable" ? "无法更新诊断日志设置" : "无法导出诊断日志"));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="backend-language-settings diagnostic-log-settings" aria-label={t("诊断日志")}>
      <strong>{t("诊断日志")}</strong>
      <label>
        <input type="checkbox" checked={state?.enabled ?? false} disabled={!state || busy}
          onChange={event => void run({ action: "enable", enabled: event.target.checked })} />
        {t("记录诊断日志")}
      </label>
      <small>{t("仅在本机记录关键诊断事件，每天一个文件。")}</small>
      {selected ? (
        <div>
          <select aria-label={t("日志日期")} value={selected} onChange={event => setDay(event.target.value)} disabled={busy}>
            {state?.days.map(date => <option key={date} value={date}>{date}</option>)}
          </select>
          <button type="button" disabled={busy} onClick={() => void run({ action: "export", day: selected })}>
            {t("导出日志")}
          </button>
        </div>
      ) : state && <small>{t("暂无诊断日志")}</small>}
      {error && <small role="alert">{error}</small>}
    </section>
  );
}
