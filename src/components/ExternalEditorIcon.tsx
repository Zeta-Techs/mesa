import { useId } from "react";
import { ExternalLink, Folder } from "lucide-react";
import { IS_MAC } from "../hotkeys";
import AgentIcon from "./AgentIcon";

/**
 * 外部编辑器 / 系统文件管理器图标（工作概览「在 XX 中打开」主按钮与下拉选项共用）：
 * - Antigravity 与 Cursor 复用仓库已引入的 Agent 官方品牌 SVG（AgentIcon）；
 * - VS Code / 访达 / Zed / Windsurf / Trae / Sublime Text / Xcode 使用自绘极简矢量标，
 *   14px 尺寸下仍清晰可辨，不额外引入第三方资产包。
 */
export default function ExternalEditorIcon({
  editorId,
  size = 14,
  className = "",
  isMac = IS_MAC,
}: {
  editorId: string;
  size?: number;
  className?: string;
  isMac?: boolean;
}) {
  const uid = useId().replace(/[^a-zA-Z0-9_-]/g, "");

  if (editorId === "antigravity") {
    return <AgentIcon agent="agy" label="Antigravity" size={size} className={className} />;
  }
  if (editorId === "cursor") {
    return <AgentIcon agent="cursor" label="Cursor" size={size} className={className} />;
  }

  const cls = `shrink-0 ${className}`;

  if (editorId === "vscode") {
    return (
      <svg
        width={size}
        height={size}
        viewBox="0 0 24 24"
        fill="none"
        aria-hidden="true"
        className={cls}
      >
        <path
          d="M2.4 8.7c-.3-.3-.3-.8 0-1.1l1.2-.9c.3-.2.7-.2 1 0l13 10.2v4.6L2.4 8.7Z"
          fill="#0065A9"
        />
        <path
          d="M2.4 15.3c-.3.3-.3.8 0 1.1l1.2.9c.3.2.7.2 1 0l13-10.2V2.5L2.4 15.3Z"
          fill="#007ACC"
        />
        <path
          d="M17.6 2.5 21.6 4.5c.25.13.4.39.4.68v13.64c0 .29-.15.55-.4.68l-4 2V2.5Z"
          fill="#1F9CF0"
        />
      </svg>
    );
  }

  if (editorId === "finder") {
    if (!isMac) {
      return <Folder size={size} strokeWidth={1.8} className={`${cls} text-l3`} aria-hidden="true" />;
    }
    const clipId = `finder-clip-${uid}`;
    return (
      <svg
        width={size}
        height={size}
        viewBox="0 0 24 24"
        fill="none"
        aria-hidden="true"
        className={cls}
      >
        <defs>
          <clipPath id={clipId}>
            <rect x="2" y="2" width="20" height="20" rx="5" />
          </clipPath>
        </defs>
        <g clipPath={`url(#${clipId})`}>
          <rect x="2" y="2" width="20" height="20" fill="#2294F2" />
          <path
            d="M12.9 2C11.3 6.8 10.8 10.5 11.5 13.7h1.7c-.6 2.9-.4 5.7.3 8.3H22V2h-9.1Z"
            fill="#A6DCFF"
          />
        </g>
        <path
          d="M7.8 7.8v2.5M16.2 7.8v2.5"
          stroke="#15375C"
          strokeWidth="1.9"
          strokeLinecap="round"
        />
        <path
          d="M6.9 15.5c1.6 2.3 8.6 2.3 10.2 0"
          stroke="#15375C"
          strokeWidth="1.75"
          strokeLinecap="round"
        />
      </svg>
    );
  }

  if (editorId === "zed") {
    return (
      <svg
        width={size}
        height={size}
        viewBox="0 0 24 24"
        fill="none"
        aria-hidden="true"
        className={cls}
      >
        <rect x="2.5" y="2.5" width="19" height="19" rx="4" stroke="#2E7CF6" strokeWidth="2.1" />
        <path
          d="M7.5 8h9L7.5 16h9"
          stroke="#2E7CF6"
          strokeWidth="2.1"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    );
  }

  if (editorId === "windsurf") {
    return (
      <svg
        width={size}
        height={size}
        viewBox="0 0 24 24"
        fill="none"
        aria-hidden="true"
        className={cls}
      >
        <path
          d="M4 17.5C6.8 11.5 9.8 6 12.2 6c1.5 0 1.4 4.2 3.1 4.2 1.2 0 2.7-2.2 4.7-4.2-2.6 6.2-5.7 12-8.2 12-1.5 0-1.4-4-3.1-4-1.2 0-2.7 1.6-4.7 3.5Z"
          fill="#09B6A2"
        />
      </svg>
    );
  }

  if (editorId === "trae") {
    return (
      <svg
        width={size}
        height={size}
        viewBox="0 0 24 24"
        fill="none"
        aria-hidden="true"
        className={cls}
      >
        <rect x="2.5" y="2.5" width="19" height="19" rx="4.5" fill="#1AD67B" />
        <path
          d="M7 8.2h10M12 8.2v8.6"
          stroke="#0D2618"
          strokeWidth="2.4"
          strokeLinecap="round"
        />
      </svg>
    );
  }

  if (editorId === "sublime") {
    return (
      <svg
        width={size}
        height={size}
        viewBox="0 0 24 24"
        fill="none"
        aria-hidden="true"
        className={cls}
      >
        <path d="M5 7.4 19 3v4.4L5 11.8V7.4Z" fill="#FF9800" />
        <path d="M5 11.8 19 16.2v-4.4L5 7.4v4.4Z" fill="#F57C00" />
        <path d="M5 16.6 19 12.2v4.4L5 21v-4.4Z" fill="#FF9800" />
      </svg>
    );
  }

  if (editorId === "xcode") {
    return (
      <svg
        width={size}
        height={size}
        viewBox="0 0 24 24"
        fill="none"
        aria-hidden="true"
        className={cls}
      >
        <rect x="2.5" y="2.5" width="19" height="19" rx="4.5" fill="#167EFB" />
        <path
          d="M7.5 17 12 6.8 16.5 17M9.3 13.4h5.4"
          stroke="#FFFFFF"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    );
  }

  return <ExternalLink size={size} strokeWidth={1.8} className={`${cls} text-l3`} aria-hidden="true" />;
}
