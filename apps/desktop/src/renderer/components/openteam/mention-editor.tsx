import { ButtonPrimitive } from "../ui/button-primitive";
import type { ClipboardEvent, CSSProperties, KeyboardEvent, MutableRefObject } from "react";
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useVirtualWindow } from "../../hooks/use-virtual-window";
import { cn } from "../../lib/cn";
import {
  type MentionOption,
  type MentionSegment,
  mentionPlainText,
  mentionRichText,
  moveMentionSelection,
  shouldRefreshMentionPickerOnKeyUp,
} from "../../lib/mentions";
import { BotAvatar } from "./avatar";

const serializeNode = (node: Node, output: MentionSegment[]) => {
  if (node.nodeType === Node.TEXT_NODE) {
    if (node.textContent) output.push({ type: "text", text: node.textContent });
    return;
  }
  if (!(node instanceof HTMLElement)) return;
  if (node.dataset.mentionId) {
    output.push({
      type: "mention",
      id: node.dataset.mentionId,
      label: node.dataset.mentionLabel ?? node.textContent?.replace(/^@/, "") ?? "",
      handle: node.dataset.mentionHandle ?? "",
      trigger: node.dataset.mentionTrigger === "/" ? "/" : "@",
    });
    return;
  }
  if (node.tagName === "BR") {
    output.push({ type: "text", text: "\n" });
    return;
  }
  const block = node !== node.parentElement && ["DIV", "P"].includes(node.tagName);
  const before = output.length;
  for (const child of node.childNodes) serializeNode(child, output);
  if (block && output.length > before) output.push({ type: "text", text: "\n" });
};

const editorSegments = (editor: HTMLDivElement): MentionSegment[] => {
  const output: MentionSegment[] = [];
  for (const child of editor.childNodes) serializeNode(child, output);
  const final = output.at(-1);
  if (final?.type === "text" && final.text.endsWith("\n")) {
    final.text = final.text.slice(0, -1);
    if (!final.text) output.pop();
  }
  return output;
};

const currentMentionQuery = (editor: HTMLDivElement) => {
  const selection = window.getSelection();
  if (!selection?.rangeCount || !selection.isCollapsed) return null;
  const range = selection.getRangeAt(0);
  if (!editor.contains(range.startContainer) || range.startContainer.nodeType !== Node.TEXT_NODE) {
    return null;
  }
  const prefix = range.startContainer.textContent?.slice(0, range.startOffset) ?? "";
  const match = prefix.match(/(?:^|\s)([@/])([\p{L}\p{N}:._-]*)$/u);
  if (!match) return null;
  return {
    trigger: match[1] as "@" | "/",
    query: (match[2] ?? "").toLocaleLowerCase("en-US"),
    startOffset: range.startOffset - (match[2]?.length ?? 0) - 1,
    range: range.cloneRange(),
  };
};

export function MentionEditor({
  className,
  style,
  disabled,
  editorRef,
  options,
  placeholder,
  value,
  onChange,
  onHeightChange,
  onPaste,
  onSubmit,
  onEscape,
}: {
  className?: string;
  style?: CSSProperties;
  disabled?: boolean;
  editorRef: MutableRefObject<HTMLDivElement | null>;
  options: readonly MentionOption[];
  placeholder?: string;
  value: string;
  onChange: (plainText: string, richText: string | undefined) => void;
  onHeightChange?: (height: number) => void;
  onPaste?: (event: ClipboardEvent<HTMLDivElement>) => void;
  onSubmit: () => void;
  onEscape?: () => void;
}) {
  const [trigger, setTrigger] = useState<"@" | "/">("@");
  const [query, setQuery] = useState<string | null>(null);
  const [activeIndex, setActiveIndex] = useState(0);
  const [pickerPosition, setPickerPosition] = useState({ left: 8, top: 8 });
  const mentionRange = useRef<Range | null>(null);
  const queryRef = useRef<string | null>(null);
  const optionAvatarById = useRef(new Map<string, HTMLElement>());
  const listScrollRef = useRef<HTMLDivElement>(null);
  const listboxId = useId();

  const searchableOptions = useMemo(
    () =>
      options.map((option) => ({
        option,
        label: option.label.toLocaleLowerCase("en-US"),
        handle: option.handle.toLocaleLowerCase("en-US"),
      })),
    [options]
  );
  const filtered = useMemo(() => {
    if (query === null) return [];
    return searchableOptions
      .filter((entry) => (entry.option.trigger ?? "@") === trigger && (entry.label.includes(query) || entry.handle.includes(query)))
      .map(({ option }) => option);
  }, [query, searchableOptions, trigger]);
  const estimateOptionSize = useCallback(() => 28, []);
  const optionKey = useCallback(
    (index: number) => filtered[index]?.id ?? `missing:${index}`,
    [filtered]
  );
  const {
    measureElement: measureOption,
    totalSize: optionListSize,
    virtualItems: virtualOptions,
  } = useVirtualWindow({
    activeIndex,
    count: filtered.length,
    estimateSize: estimateOptionSize,
    getKey: optionKey,
    initialViewportSize: 320,
    maxItems: 32,
    overscan: 112,
    scrollRef: listScrollRef,
  });

  const emit = useCallback(() => {
    const editor = editorRef.current;
    if (!editor) return;
    const segments = editorSegments(editor);
    const hasMention = segments.some((segment) => segment.type === "mention");
    onChange(mentionPlainText(segments), hasMention ? mentionRichText(segments) : undefined);
    onHeightChange?.(editor.scrollHeight);
  }, [editorRef, onChange, onHeightChange]);

  const refreshPicker = useCallback(() => {
    const editor = editorRef.current;
    if (!editor) return;
    const mention = currentMentionQuery(editor);
    if (!mention) {
      setQuery(null);
      queryRef.current = null;
      mentionRange.current = null;
      return;
    }
    mentionRange.current = mention.range;
    if (queryRef.current !== mention.query) setActiveIndex(0);
    queryRef.current = mention.query;
    setQuery(mention.query);
    setTrigger(mention.trigger);
  }, [editorRef]);

  useLayoutEffect(() => {
    if (query === null) return;
    const range = mentionRange.current;
    if (!range || range.startContainer.nodeType !== Node.TEXT_NODE) return;
    const pickerHeight = filtered.length === 0 ? 50 : Math.min(320, filtered.length * 28 + 12);
    const startOffset = Math.max(0, range.startOffset - query.length - 1);
    const anchorRange = range.cloneRange();
    anchorRange.setStart(range.startContainer, startOffset);
    anchorRange.setEnd(
      range.startContainer,
      Math.min(startOffset + 1, range.startContainer.textContent?.length ?? 0)
    );
    const anchor = anchorRange.getBoundingClientRect();
    const caret = range.getBoundingClientRect();
    const width = Math.min(360, window.innerWidth - 16);
    setPickerPosition({
      left: Math.round(Math.max(8, Math.min(anchor.left, window.innerWidth - width - 8))),
      top: Math.round(Math.max(8, caret.top - pickerHeight - 8)),
    });
  }, [filtered.length, query]);

  const insertMention = useCallback(
    (option: MentionOption) => {
      const editor = editorRef.current;
      const range = mentionRange.current;
      if (!editor || !range || query === null || range.startContainer.nodeType !== Node.TEXT_NODE) {
        return;
      }
      range.setStart(range.startContainer, Math.max(0, range.startOffset - query.length - 1));
      range.deleteContents();
      const token = document.createElement("span");
      token.contentEditable = "false";
      token.dataset.mentionId = option.id;
      token.dataset.mentionLabel = option.label;
      token.dataset.mentionHandle = option.handle;
      token.dataset.mentionTrigger = option.trigger ?? "@";
      token.className =
        "mx-1 -mb-[2px] -mt-[3px] inline-flex items-center gap-1 rounded bg-[#e9e9e9] py-0.5 pl-1 pr-1.5 align-baseline text-[14px] font-medium leading-5 text-foreground dark:bg-[#464646]";
      const dot = document.createElement("span");
      dot.className = "grid size-4 shrink-0 place-items-center overflow-hidden";
      const avatar = optionAvatarById.current.get(option.id)?.cloneNode(true);
      if (avatar) dot.append(avatar);
      else {
        dot.classList.add("rounded-full");
        dot.style.backgroundColor = option.color ?? "#8b8b8b";
      }
      const label = document.createElement("span");
      label.textContent = option.label;
      token.append(dot, label);
      const space = document.createTextNode(" ");
      range.insertNode(space);
      range.insertNode(token);
      range.setStartAfter(space);
      range.collapse(true);
      const selection = window.getSelection();
      selection?.removeAllRanges();
      selection?.addRange(range);
      setQuery(null);
      queryRef.current = null;
      mentionRange.current = null;
      emit();
      editor.focus();
    },
    [editorRef, emit, query]
  );

  // Clear on commit: a delayed passive effect from an empty draft can otherwise
  // erase a fast dictation result appended before the next React render.
  useLayoutEffect(() => {
    const editor = editorRef.current;
    if (!editor) return;
    if (value) {
      // Native editing already owns the matching DOM (including mention chips).
      // An externally recovered draft must also be written into the editor.
      if (mentionPlainText(editorSegments(editor)) !== value) {
        editor.textContent = value;
        onHeightChange?.(editor.scrollHeight);
      }
      return;
    }
    // Chromium leaves a <br> after deleting the final character. It has no
    // textContent, but still prevents the :empty placeholder from appearing.
    if (!editor.hasChildNodes()) return;
    const keepCaret = document.activeElement === editor;
    editor.replaceChildren();
    if (keepCaret) {
      editor.focus({ preventScroll: true });
      const range = document.createRange();
      range.selectNodeContents(editor);
      range.collapse(false);
      const selection = window.getSelection();
      selection?.removeAllRanges();
      selection?.addRange(range);
    }
    onHeightChange?.(editor.scrollHeight);
  }, [editorRef, onHeightChange, value]);

  useEffect(() => {
    if (query === null || filtered.length === 0) return;
    if (activeIndex >= filtered.length) {
      setActiveIndex(0);
      return;
    }
    const frame = window.requestAnimationFrame(() => {
      document
        .getElementById(`${listboxId}-option-${activeIndex}`)
        ?.scrollIntoView({ block: "nearest" });
    });
    return () => window.cancelAnimationFrame(frame);
  }, [activeIndex, filtered.length, listboxId, query]);

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.nativeEvent.isComposing) return;
    if (query !== null && filtered.length > 0) {
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        setActiveIndex((current) =>
          moveMentionSelection(current, filtered.length, event.key === "ArrowDown" ? 1 : -1)
        );
        return;
      }
      if (event.key === "Home" || event.key === "End") {
        event.preventDefault();
        setActiveIndex(event.key === "Home" ? 0 : filtered.length - 1);
        return;
      }
      if (event.key === "Enter" || event.key === "Tab") {
        event.preventDefault();
        const option = filtered[activeIndex];
        if (option) insertMention(option);
        return;
      }
    }
    if (event.key === "Escape" && query !== null) {
      event.preventDefault();
      setQuery(null);
      queryRef.current = null;
      mentionRange.current = null;
      return;
    }
    if (event.key === "Escape" && onEscape) {
      event.preventDefault();
      onEscape();
      return;
    }
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      onSubmit();
    }
  };

  // Keep the placeholder out of inline layout: Chromium can otherwise reuse a
  // pasted block's caret baseline after the editor is cleared.
  return (
    <>
      <div
        aria-label="Message"
        className={cn(
          "whitespace-pre-wrap break-words empty:before:float-left empty:before:h-0 empty:before:pointer-events-none empty:before:text-[#b7b7b7] empty:before:content-[attr(data-placeholder)] dark:empty:before:text-[#6d6d6d]",
          className
        )}
        contentEditable={!disabled}
        style={style}
        data-placeholder={placeholder}
        aria-activedescendant={
          query !== null && filtered.length > 0 ? `${listboxId}-option-${activeIndex}` : undefined
        }
        aria-autocomplete="list"
        aria-controls={query !== null && filtered.length > 0 ? listboxId : undefined}
        aria-expanded={query !== null}
        aria-haspopup="listbox"
        onBlur={() =>
          window.setTimeout(() => {
            setQuery(null);
            queryRef.current = null;
            mentionRange.current = null;
          }, 120)
        }
        onInput={() => {
          emit();
          refreshPicker();
        }}
        onKeyDown={handleKeyDown}
        onKeyUp={(event) => {
          if (!shouldRefreshMentionPickerOnKeyUp(event.key, query !== null)) return;
          refreshPicker();
        }}
        onPaste={(event) => {
          onPaste?.(event);
          if (event.defaultPrevented) return;
          event.preventDefault();
          const text = event.clipboardData.getData("text/plain");
          const trimmed = text.trimEnd();
          // Trailing line breaks in copied text expand the composer with empty rows.
          const hasTrailingLineBreak = /[\r\n]/.test(text.slice(trimmed.length));
          document.execCommand("insertText", false, trimmed && hasTrailingLineBreak ? trimmed : text);
          emit();
          refreshPicker();
        }}
        ref={editorRef}
        role="textbox"
        spellCheck={false}
        suppressContentEditableWarning
      />
      {query !== null && (
        <div
          aria-label="Mention suggestions"
          className="fixed z-[2000] w-[min(360px,calc(100vw-16px))] overflow-hidden rounded-[12px] border-[0.5px] border-[#dedede] bg-[#fcfcfc] shadow-[0_8px_24px_rgba(0,0,0,0.18)] dark:border-[#444] dark:bg-[#2f2f2f]"
          style={pickerPosition}
        >
          {filtered.length === 0 ? (
            <div className="flex flex-col gap-0.5 px-3 py-2 leading-[1.3]">
              <span className="text-[13px] text-foreground">
                {query.trim() ? `No matches for “${query.trim()}”` : "No one to mention yet"}
              </span>
              <span className="text-[11px] text-[#737373] dark:text-[#a8a8a8]">
                Press Esc to close
              </span>
            </div>
          ) : (
            <div className="max-h-80 w-full overscroll-contain overflow-y-auto" ref={listScrollRef}>
              <ul
                aria-label="Mention"
                className="relative m-0 list-none px-1.5"
                id={listboxId}
                role="listbox"
                style={{ height: optionListSize }}
              >
                {virtualOptions.map((virtualOption) => {
                  const option = filtered[virtualOption.index];
                  if (!option) return null;
                  return (
                    <li
                      aria-posinset={virtualOption.index + 1}
                      aria-setsize={filtered.length}
                      className="absolute inset-x-1.5 top-0"
                      key={option.id}
                      ref={(node) => measureOption(virtualOption.index, virtualOption.key, node)}
                      role="presentation"
                      style={{ transform: `translateY(${virtualOption.start}px)` }}
                    >
                      <ButtonPrimitive
                        aria-selected={virtualOption.index === activeIndex}
                        className={cn(
                          "flex h-7 w-full min-w-0 cursor-pointer items-center gap-1.5 rounded-[6px] border-0 bg-transparent px-2 text-left text-[14px] leading-5 text-foreground outline-none",
                          virtualOption.index === activeIndex && "bg-[#e9e9e9] dark:bg-[#464646]"
                        )}
                        data-mention-option-id={option.id}
                        id={`${listboxId}-option-${virtualOption.index}`}
                        onPointerDown={(event) => {
                          if (event.button !== 0) return;
                          event.preventDefault();
                          insertMention(option);
                        }}
                        onPointerMove={() => setActiveIndex(virtualOption.index)}
                        role="option"
                        tabIndex={-1}
                        type="button"
                      >
                        <span
                          className="grid size-4 shrink-0 place-items-center overflow-hidden"
                          data-mention-avatar=""
                          ref={(node) => {
                            if (node) optionAvatarById.current.set(option.id, node);
                            else optionAvatarById.current.delete(option.id);
                          }}
                        >
                          {option.id === "__everyone__" || option.kind === "connection" || option.kind === "skill" ? (
                            <span className="grid size-4 place-items-center rounded-full bg-[#e9e9e9] text-[11px] font-semibold leading-none text-[#737373] dark:bg-[#464646] dark:text-[#a8a8a8]">
                              {option.trigger ?? "@"}
                            </span>
                          ) : (
                            <BotAvatar
                              bot={{
                                id: option.id,
                                color: option.color ?? "#878787",
                                icon: option.icon ?? "helmet",
                                hasAvatar: option.hasAvatar,
                                updatedAt: option.updatedAt,
                              }}
                              size="activity"
                            />
                          )}
                        </span>
                        <span className="min-w-0 flex-1 truncate">{option.label}</span>
                        <span className="shrink-0 text-[14px] text-[#737373] dark:text-[#a8a8a8]">
                          {option.kind === "skill" ? "Skill" : option.kind === "connection" ? option.status ?? "Connection" : "Bot"}
                        </span>
                      </ButtonPrimitive>
                    </li>
                  );
                })}
              </ul>
            </div>
          )}
        </div>
      )}
    </>
  );
}
