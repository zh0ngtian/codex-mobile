import "./polyfills";
import { mobileLogAvailable, recordMobileLog } from "./diagnostics/mobile-log";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { I18nProvider } from "./i18n";
import {
  applyRuntimeEnvironment,
  type AndroidWebViewBridge,
} from "./ui/runtime-environment";
import "./styles.css";
import { applyFontSize, readFontSize } from "./ui/font-size";

applyFontSize(readFontSize());
if (mobileLogAvailable()) {
  recordMobileLog("app_started");
  window.addEventListener("error", event => {
    if (event instanceof ErrorEvent) recordMobileLog("web_runtime_error");
  });
  window.addEventListener("unhandledrejection", () => recordMobileLog("web_runtime_error"));
}

const nativeBridge = (
  window as typeof window & { JsBridge?: AndroidWebViewBridge }
).JsBridge;

applyRuntimeEnvironment(
  document.documentElement,
  navigator.userAgent,
  nativeBridge,
);

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <I18nProvider>
      <App />
    </I18nProvider>
  </StrictMode>,
);
