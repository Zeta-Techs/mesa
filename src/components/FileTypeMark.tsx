import {
  BookMarked,
  File,
  FileArchive,
  FileAudio,
  FileBraces,
  FileClock,
  FileCode,
  FileCog,
  FileImage,
  FilePenLine,
  FileSpreadsheet,
  FileTerminal,
  FileText,
  FileType,
  FileVideo,
  Presentation,
  type LucideIcon,
} from "lucide-react";
import type { CSSProperties, ReactNode } from "react";
import { fileTypeIcon, type FileGlyph } from "../file-icons";

const GLYPHS: Record<FileGlyph, LucideIcon> = {
  pdf: FileText,
  word: FileType,
  sheet: FileSpreadsheet,
  slides: Presentation,
  note: FilePenLine,
  text: FileText,
  citation: BookMarked,
  code: FileCode,
  braces: FileBraces,
  config: FileCog,
  terminal: FileTerminal,
  image: FileImage,
  audio: FileAudio,
  video: FileVideo,
  archive: FileArchive,
  backup: FileClock,
};

/**
 * 全站统一文件类型图标：代码/标记/配置类文件自动使用无底框 IDE 风格专业矢量符号（M↓、React 原子、
 * TS/JS 与橙色测试标、Rust 齿轮、Python 双蛇、{} 等），办公/科研/媒体与未收录类型沿用语义线条图标；
 * 浅色主题统一经 .ccode-file-glyph 压暗保对比度。
 */
export function FileTypeGlyph({ path, size = 14 }: { path: string; size?: number }) {
  const symbol = renderDevFileSymbol(path, size);
  if (symbol) return symbol;
  const icon = fileTypeIcon(path);
  const Icon = icon ? GLYPHS[icon.glyph] : File;
  return (
    <Icon
      aria-hidden="true"
      size={size}
      strokeWidth={1.8}
      className={icon ? "ccode-file-glyph shrink-0" : "shrink-0 text-l4"}
      style={icon ? ({ "--file-glyph": icon.color } as CSSProperties) : undefined}
    />
  );
}

/** 文件行行首标识：槽宽 15px，与文件夹图标齐平。 */
export default function FileTypeMark({ path }: { path: string }) {
  return (
    <span aria-hidden="true" className="flex w-[15px] shrink-0 items-center justify-center">
      <FileTypeGlyph path={path} size={15} />
    </span>
  );
}

/** 16px 槽位文件符号（供本轮改动卡等大行高文件清单使用） */
export function FileSymbolMark({ path, size = 16, className = "w-4" }: { path: string; size?: number; className?: string }) {
  return (
    <span aria-hidden="true" className={`flex shrink-0 items-center justify-center ${className}`}>
      <FileTypeGlyph path={path} size={size} />
    </span>
  );
}

/** 从路径拆出小写文件名与扩展名，同时识别 *.test.* / *.spec.* 测试文件 */
function inspectFilePath(path: string): { name: string; ext: string; isTest: boolean } {
  const name = (path.split(/[\\/]/).pop() ?? path).toLowerCase();
  const dot = name.lastIndexOf(".");
  const ext = dot > 0 && dot < name.length - 1 ? name.slice(dot + 1) : "";
  const isTest = /\.(?:test|spec)\.[^.]+$/.test(name) || /_test\.[^.]+$/.test(name);
  return { name, ext, isTest };
}

function glyphStyle(color: string): CSSProperties {
  return { "--file-glyph": color } as CSSProperties;
}

/** 命中常见代码/标记/配置后缀时返回无底框 IDE 风格纯矢量符号；未命中返回 null 由 Lucide 线条兜底 */
function renderDevFileSymbol(path: string, size: number): ReactNode {
  const { name, ext, isTest } = inspectFilePath(path);
  let body: ReactNode = null;

  if (ext === "md" || ext === "markdown" || ext === "mdx" || ext === "qmd") {
    body = (
      <svg
        width={size}
        height={size}
        viewBox="0 0 16 16"
        aria-hidden="true"
        data-file-symbol="markdown"
        className="ccode-file-glyph shrink-0"
        style={glyphStyle("#52b86a")}
      >
        <path
          fill="currentColor"
          d="M0.9 11.8V4.2h1.55l2.2 3.15L6.85 4.2H8.4v7.6H6.95V6.7L4.65 9.9 2.35 6.7v5.1H0.9zm10.9-7.6h1.45v4.75l1.25-1.25 1 1-2.98 3-2.97-3 1-1 1.25 1.25V4.2z"
        />
      </svg>
    );
  } else if (ext === "tsx" || ext === "jsx") {
    body = (
      <svg
        width={size}
        height={size}
        viewBox="0 0 16 16"
        aria-hidden="true"
        data-file-symbol="react"
        className="ccode-file-glyph shrink-0"
        style={glyphStyle(isTest ? "#e38333" : "#51c8f0")}
      >
        <circle cx="8" cy="8" r="1.4" fill="currentColor" />
        <ellipse cx="8" cy="8" rx="6.6" ry="2.55" fill="none" stroke="currentColor" strokeWidth="1.05" />
        <ellipse
          cx="8"
          cy="8"
          rx="6.6"
          ry="2.55"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.05"
          transform="rotate(60 8 8)"
        />
        <ellipse
          cx="8"
          cy="8"
          rx="6.6"
          ry="2.55"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.05"
          transform="rotate(120 8 8)"
        />
      </svg>
    );
  } else if (ext === "ts" || ext === "mts" || ext === "cts") {
    body = (
      <svg
        width={size}
        height={size}
        viewBox="0 0 16 16"
        aria-hidden="true"
        data-file-symbol={isTest ? "ts-test" : "ts"}
        className="ccode-file-glyph shrink-0"
        style={glyphStyle(isTest ? "#e38333" : "#4294e3")}
      >
        <path fill="currentColor" d="M1.1 4.1h6.3v1.45H5.05v6.35H3.45V5.55H1.1V4.1z" />
        <path
          fill="none"
          stroke="currentColor"
          strokeWidth="1.55"
          strokeLinecap="round"
          d="M14.1 5.65c-.45-.58-1.22-.9-2.18-.9-1.22 0-2.07.55-2.07 1.42 0 .95.88 1.32 2.2 1.6 1.42.3 2.35.72 2.35 1.82 0 1.02-1 1.65-2.42 1.65-1.08 0-1.98-.32-2.5-.98"
        />
      </svg>
    );
  } else if (ext === "js" || ext === "mjs" || ext === "cjs") {
    body = (
      <svg
        width={size}
        height={size}
        viewBox="0 0 16 16"
        aria-hidden="true"
        data-file-symbol={isTest ? "js-test" : "js"}
        className="ccode-file-glyph shrink-0"
        style={glyphStyle(isTest ? "#e38333" : "#e6c24a")}
      >
        <path
          fill="none"
          stroke="currentColor"
          strokeWidth="1.55"
          strokeLinecap="round"
          d="M5.8 4.4v5.25c0 1.1-.68 1.65-1.75 1.65-.72 0-1.28-.26-1.65-.72M14.1 5.65c-.45-.58-1.22-.9-2.18-.9-1.22 0-2.07.55-2.07 1.42 0 .95.88 1.32 2.2 1.6 1.42.3 2.35.72 2.35 1.82 0 1.02-1 1.65-2.42 1.65-1.08 0-1.98-.32-2.5-.98"
        />
      </svg>
    );
  } else if (ext === "rs") {
    body = (
      <svg
        width={size}
        height={size}
        viewBox="0 0 16 16"
        aria-hidden="true"
        data-file-symbol="rust"
        className="ccode-file-glyph shrink-0"
        style={glyphStyle("#dea584")}
      >
        <circle cx="8" cy="8" r="3.9" fill="none" stroke="currentColor" strokeWidth="1.9" />
        <path
          stroke="currentColor"
          strokeWidth="1.75"
          strokeLinecap="round"
          d="M8 1.5v1.3M8 13.2v1.3M1.5 8h1.3M13.2 8h1.3M3.4 3.4l.92.92M11.68 11.68l.92.92M12.6 3.4l-.92.92M4.32 11.68l-.92.92"
        />
      </svg>
    );
  } else if (ext === "py" || ext === "ipynb") {
    body = (
      <svg
        width={size}
        height={size}
        viewBox="0 0 16 16"
        aria-hidden="true"
        data-file-symbol="python"
        className="shrink-0"
      >
        <path
          className="ccode-file-glyph"
          style={glyphStyle("#4b8bbe")}
          fill="currentColor"
          d="M7.9 1.6c-2.9 0-2.75 1.25-2.75 1.25v1.3h2.8v.4H4.05S2.2 4.35 2.2 7.25s1.62 2.8 1.62 2.8h.97V8.7s-.05-1.62 1.6-1.62h2.75s1.55.02 1.55-1.5V3.05S10.92 1.6 7.9 1.6zm-1.52.84a.55.55 0 1 1 0 1.1.55.55 0 0 1 0-1.1z"
        />
        <path
          className="ccode-file-glyph"
          style={glyphStyle("#e6c24a")}
          fill="currentColor"
          d="M8.1 14.4c2.9 0 2.75-1.25 2.75-1.25v-1.3h-2.8v-.4h3.9s1.85.2 1.85-2.7-1.62-2.8-1.62-2.8h-.97v1.35s.05 1.62-1.6 1.62H6.86s-1.55-.02-1.55 1.5v2.53S5.08 14.4 8.1 14.4zm1.52-.84a.55.55 0 1 1 0-1.1.55.55 0 0 1 0 1.1z"
        />
      </svg>
    );
  } else if (ext === "json" || ext === "jsonc" || ext === "jsonl" || ext === "ndjson") {
    body = (
      <svg
        width={size}
        height={size}
        viewBox="0 0 16 16"
        aria-hidden="true"
        data-file-symbol="json"
        className="ccode-file-glyph shrink-0"
        style={glyphStyle("#d8b648")}
      >
        <path
          fill="none"
          stroke="currentColor"
          strokeWidth="1.5"
          strokeLinecap="round"
          strokeLinejoin="round"
          d="M6.2 2.8C4.8 2.8 4.4 3.5 4.4 4.7v1.6c0 .9-.45 1.4-1.25 1.7.8.3 1.25.8 1.25 1.7v1.6c0 1.2.4 1.9 1.8 1.9M9.8 2.8c1.4 0 1.8.7 1.8 1.9v1.6c0 .9.45 1.4 1.25 1.7-.8.3-1.25.8-1.25 1.7v1.6c0 1.2-.4 1.9-1.8 1.9"
        />
      </svg>
    );
  } else if (ext === "css" || ext === "scss") {
    body = (
      <svg
        width={size}
        height={size}
        viewBox="0 0 16 16"
        aria-hidden="true"
        data-file-symbol={ext}
        className="ccode-file-glyph shrink-0"
        style={glyphStyle(ext === "scss" ? "#d46fa1" : "#4da6e8")}
      >
        <path
          fill="none"
          stroke="currentColor"
          strokeWidth="1.5"
          strokeLinecap="round"
          d="M6.3 3L4.9 13M11.1 3L9.7 13M3 6.2h10.4M2.6 9.8H13"
        />
      </svg>
    );
  } else if (ext === "html" || ext === "htm" || ext === "xml" || ext === "csl" || ext === "svg") {
    body = (
      <svg
        width={size}
        height={size}
        viewBox="0 0 16 16"
        aria-hidden="true"
        data-file-symbol={ext === "svg" ? "svg" : "markup"}
        className="ccode-file-glyph shrink-0"
        style={glyphStyle(ext === "svg" ? "#d99a3a" : "#e4653e")}
      >
        <path
          fill="none"
          stroke="currentColor"
          strokeWidth="1.45"
          strokeLinecap="round"
          strokeLinejoin="round"
          d="M5.1 4.7L1.8 8l3.3 3.3M10.9 4.7L14.2 8l-3.3 3.3M9.1 3.7L6.9 12.3"
        />
      </svg>
    );
  } else if (ext === "sh" || ext === "bash" || ext === "zsh") {
    body = (
      <svg
        width={size}
        height={size}
        viewBox="0 0 16 16"
        aria-hidden="true"
        data-file-symbol="shell"
        className="ccode-file-glyph shrink-0"
        style={glyphStyle("#7cc96b")}
      >
        <path
          fill="none"
          stroke="currentColor"
          strokeWidth="1.6"
          strokeLinecap="round"
          strokeLinejoin="round"
          d="M2.5 4.8L6.2 8l-3.7 3.2M7.8 11.2h5.7"
        />
      </svg>
    );
  } else if (ext === "vue") {
    body = (
      <svg
        width={size}
        height={size}
        viewBox="0 0 16 16"
        aria-hidden="true"
        data-file-symbol="vue"
        className="ccode-file-glyph shrink-0"
        style={glyphStyle("#42b883")}
      >
        <path fill="currentColor" d="M1.4 3.1L8 13.8 14.6 3.1h-2.5L8 9.6 3.9 3.1H1.4z" />
        <path fill="currentColor" opacity="0.6" d="M4.6 3.1L8 8.7l3.4-5.6H9.4L8 5.4 6.6 3.1H4.6z" />
      </svg>
    );
  } else if (ext === "toml") {
    body = (
      <svg
        width={size}
        height={size}
        viewBox="0 0 16 16"
        aria-hidden="true"
        data-file-symbol="toml"
        className="ccode-file-glyph shrink-0"
        style={glyphStyle("#9ba3b4")}
      >
        <path
          fill="none"
          stroke="currentColor"
          strokeWidth="1.45"
          strokeLinecap="round"
          strokeLinejoin="round"
          d="M4.2 3H2.4v10h1.8M11.8 3h1.8v10h-1.8M5.8 5.2h4.4M8 5.2v6"
        />
      </svg>
    );
  } else if (ext === "yaml" || ext === "yml") {
    body = (
      <svg
        width={size}
        height={size}
        viewBox="0 0 16 16"
        aria-hidden="true"
        data-file-symbol="yaml"
        className="ccode-file-glyph shrink-0"
        style={glyphStyle("#d95b62")}
      >
        <path
          fill="none"
          stroke="currentColor"
          strokeWidth="1.6"
          strokeLinecap="round"
          d="M4.4 3.4v5.7M4.4 12.1v.3M7.8 4.8h5.4M7.8 8h5.4M7.8 11.2h3.8"
        />
      </svg>
    );
  } else if (name === ".gitignore" || name === ".gitattributes") {
    body = (
      <svg
        width={size}
        height={size}
        viewBox="0 0 16 16"
        aria-hidden="true"
        data-file-symbol="git"
        className="ccode-file-glyph shrink-0"
        style={glyphStyle("#e45c3a")}
      >
        <circle cx="5" cy="4" r="1.45" fill="none" stroke="currentColor" strokeWidth="1.35" />
        <circle cx="5" cy="12" r="1.45" fill="none" stroke="currentColor" strokeWidth="1.35" />
        <circle cx="11.2" cy="6.2" r="1.45" fill="none" stroke="currentColor" strokeWidth="1.35" />
        <path
          fill="none"
          stroke="currentColor"
          strokeWidth="1.35"
          d="M5 5.45v5.1M5 10.55c0-2.4 6.2-1.1 6.2-2.9"
        />
      </svg>
    );
  } else if (ext === "go") {
    body = (
      <svg
        width={size}
        height={size}
        viewBox="0 0 16 16"
        aria-hidden="true"
        data-file-symbol="go"
        className="ccode-file-glyph shrink-0"
        style={glyphStyle("#3cb4d8")}
      >
        <path
          fill="none"
          stroke="currentColor"
          strokeWidth="1.5"
          strokeLinecap="round"
          strokeLinejoin="round"
          d="M6.8 6.1A2.75 2.75 0 1 0 7 9.9V8.2H5.2"
        />
        <circle cx="11.8" cy="8" r="2.7" fill="none" stroke="currentColor" strokeWidth="1.5" />
      </svg>
    );
  } else if (ext === "sql") {
    body = (
      <svg
        width={size}
        height={size}
        viewBox="0 0 16 16"
        aria-hidden="true"
        data-file-symbol="sql"
        className="ccode-file-glyph shrink-0"
        style={glyphStyle("#d8a83e")}
      >
        <ellipse cx="8" cy="4.2" rx="4.8" ry="1.8" fill="none" stroke="currentColor" strokeWidth="1.35" />
        <path
          fill="none"
          stroke="currentColor"
          strokeWidth="1.35"
          d="M3.2 4.2v7.6c0 1 2.15 1.8 4.8 1.8s4.8-.8 4.8-1.8V4.2M3.2 8c0 1 2.15 1.8 4.8 1.8s4.8-.8 4.8-1.8"
        />
      </svg>
    );
  } else if (ext === "tex" || ext === "ltx" || ext === "cls" || ext === "sty") {
    body = (
      <svg
        width={size}
        height={size}
        viewBox="0 0 16 16"
        aria-hidden="true"
        data-file-symbol="tex"
        className="ccode-file-glyph shrink-0"
        style={glyphStyle("#4ab39e")}
      >
        <path
          fill="none"
          stroke="currentColor"
          strokeWidth="1.45"
          strokeLinecap="round"
          strokeLinejoin="round"
          d="M1.5 4.6h4.8M3.9 4.6v6.2M10.5 6.4H7.2v4.8h3.3M7.2 8.8h2.6M11.6 4.6l3 6.2M14.6 4.6l-3 6.2"
        />
      </svg>
    );
  } else if (ext === "c" || ext === "h" || ext === "cpp" || ext === "cc" || ext === "cxx") {
    const isCpp = ext === "cpp" || ext === "cc" || ext === "cxx";
    body = (
      <svg
        width={size}
        height={size}
        viewBox="0 0 16 16"
        aria-hidden="true"
        data-file-symbol={isCpp ? "cpp" : "c"}
        className="ccode-file-glyph shrink-0"
        style={glyphStyle("#5c9be0")}
      >
        <path
          fill="none"
          stroke="currentColor"
          strokeWidth="1.6"
          strokeLinecap="round"
          d={isCpp ? "M7.8 5.5A3.1 3.1 0 1 0 7.8 10.5" : "M10.6 5.2A3.6 3.6 0 1 0 10.6 10.8"}
        />
        {isCpp && (
          <path
            fill="none"
            stroke="currentColor"
            strokeWidth="1.35"
            strokeLinecap="round"
            d="M10.3 6.5v3M8.8 8h3M13.6 6.5v3M12.1 8h3"
          />
        )}
      </svg>
    );
  }

  return body;
}
