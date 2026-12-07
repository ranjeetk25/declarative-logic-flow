import { Badge } from "./ui/badge";

export function SourceAnchor({ source }: { source: string }) {
  let url: URL | undefined;
  try {
    const parsed = new URL(source);
    if (parsed.protocol === "https:" || parsed.protocol === "http:")
      url = parsed;
  } catch {
    // Existing documents can use text labels or repository paths.
  }
  if (!url) {
    return (
      <Badge variant="outline" className="text-[10px]">
        {source}
      </Badge>
    );
  }

  const file = url.pathname.split("/").at(-1);
  const line = /^#L(\d+)$/.exec(url.hash)?.[1];
  return (
    <a
      href={url.href}
      target="_blank"
      rel="noopener noreferrer"
      title={source}
      className="break-all text-[11px] text-foreground underline underline-offset-2"
    >
      {file && line ? `${file}:${line}` : url.href}
    </a>
  );
}
