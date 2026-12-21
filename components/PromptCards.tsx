"use client";

import { useState } from "react";
import { Check, Copy } from "lucide-react";
import { DRIVERS, type DriverKey } from "@/lib/rulebook";

function CopyButton({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      // Older browsers: fall back to a hidden textarea
      const el = document.createElement("textarea");
      el.value = text;
      document.body.appendChild(el);
      el.select();
      document.execCommand("copy");
      el.remove();
    }
    setCopied(true);
    setTimeout(() => setCopied(false), 1600);
  };
  return (
    <button
      type="button"
      onClick={copy}
      className="inline-flex shrink-0 items-center gap-1 rounded-md border border-blue-200 bg-white px-2 py-1 text-xs font-semibold text-blue-700 transition hover:bg-blue-100 focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500"
      aria-label={copied ? "Copied" : "Copy prompt"}
    >
      {copied ? <Check className="h-3.5 w-3.5" aria-hidden /> : <Copy className="h-3.5 w-3.5" aria-hidden />}
      {copied ? "Copied" : "Copy"}
    </button>
  );
}

export default function PromptCards({ driver, tips = false }: { driver: DriverKey; tips?: boolean }) {
  const spec = DRIVERS[driver];
  return (
    <div className="space-y-3">
      {spec.prompts.map((text, i) => (
        <div key={i}>
          <div className="flex items-start gap-3 rounded-lg border-l-4 border-blue-600 bg-blue-50 py-3.5 pl-4 pr-3">
            <span className="mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-blue-600 text-xs font-bold text-white">
              {i + 1}
            </span>
            <p className="flex-1 text-[0.95rem] leading-relaxed text-slate-900">{text}</p>
            <CopyButton text={text} />
          </div>
          {tips ? (
            <p className="mb-2 ml-6 mt-1.5 text-sm leading-relaxed text-slate-600">
              <b className="text-slate-800">Coaching tip:</b> {spec.tips[i]}
            </p>
          ) : null}
        </div>
      ))}
    </div>
  );
}
