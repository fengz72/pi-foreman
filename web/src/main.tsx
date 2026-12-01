/**
 * 入口。
 *
 * index.html 是只读文件，里面没有 class="dark"，
 * 所以暗色主题在这里挂上去（产品定位就是暗色开发者工具）。
 */
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import App from "./App";
import "./index.css";
import { initTheme } from "./lib/theme";

initTheme();
document.documentElement.lang = "zh-CN";

const container = document.getElementById("root");
if (!container) throw new Error("找不到 #root 挂载点");

createRoot(container).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
