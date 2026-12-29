import type { ClipboardEvent, MouseEvent } from "react";

export function trimTrailingMessageBlankLines(text: string): string {
  const endOfText = text.trimEnd().length;
  // Spaces on the last line are part of the selection.
  const firstLineBreak = text.slice(endOfText).search(/[\r\n]/);
  return firstLineBreak < 0 ? text : text.slice(0, endOfText + firstLineBreak);
}

function selectionRestorer(selection: Selection) {
  const saved = selection.getRangeAt(0).cloneRange();
  const { startContainer, endContainer } = saved;
  const backward = selection.anchorNode === endContainer && selection.anchorOffset === saved.endOffset;
  return () => {
    if (
      saved.collapsed || saved.startContainer !== startContainer || saved.endContainer !== endContainer ||
      !startContainer.isConnected || !endContainer.isConnected
    ) return false;
    if (backward) {
      selection.setBaseAndExtent(endContainer, saved.endOffset, startContainer, saved.startOffset);
    } else {
      selection.setBaseAndExtent(startContainer, saved.startOffset, endContainer, saved.endOffset);
    }
    return true;
  };
}

export function messageSelectionCopyAction(event: MouseEvent<HTMLDivElement>) {
  const doc = event.currentTarget.ownerDocument;
  const selection = doc.getSelection();
  if (!selection || selection.isCollapsed || !selection.toString().trim()) return null;

  const range = selection.getRangeAt(0);
  if (!range.intersectsNode(event.currentTarget)) return null;
  if (event.button === 2 && !Array.from(range.getClientRects()).some((rect) =>
    event.clientX >= rect.left && event.clientX <= rect.right &&
    event.clientY >= rect.top && event.clientY <= rect.bottom
  )) return null;

  const restore = selectionRestorer(selection);
  return () => {
    // Use the same native copy path as the keyboard, including rich HTML.
    if (restore()) doc.execCommand("copy");
  };
}

export function trimMessageSelectionForCopy(event: ClipboardEvent<HTMLDivElement>) {
  const { currentTarget } = event;
  const doc = currentTarget.ownerDocument;
  const selection = doc.getSelection();
  if (event.defaultPrevented || !selection || selection.isCollapsed) return;

  const text = selection.toString();
  const trimmed = trimTrailingMessageBlankLines(text);
  if (trimmed === text || !trimmed.trim()) return;

  const range = selection.getRangeAt(0);
  const { startContainer, startOffset, endContainer, endOffset } = range;
  if (!currentTarget.contains(startContainer)) return;

  // Start at the end of the range so a selection can span several message bubbles.
  const walker = doc.createTreeWalker(range.commonAncestorContainer, NodeFilter.SHOW_TEXT);
  const firstUnselectedChild = endContainer.childNodes[endOffset];
  walker.currentNode = firstUnselectedChild ?? endContainer;
  const lastText = endContainer instanceof Text
    ? endContainer
    : firstUnselectedChild ? walker.previousNode() : walker.lastChild() ?? walker.previousNode();
  const restore = selectionRestorer(selection);
  const copyRange = range.cloneRange();
  for (let node = lastText; node instanceof Text && range.intersectsNode(node); node = walker.previousNode()) {
    const parent = node.parentElement;
    if (!parent?.closest(".message-bubble")) continue;
    const start = node === startContainer ? startOffset : 0;
    const end = node === endContainer ? endOffset : node.length;
    const content = trimTrailingMessageBlankLines(node.data.slice(start, end));
    if (!content) continue;
    if (parent.closest("code, pre")) return;

    // A shortened native range still copies rich HTML and leaves internal spacing intact.
    copyRange.setEnd(node, start + content.length);
    selection.removeAllRanges();
    selection.addRange(copyRange);
    if (selection.toString() !== trimmed) {
      restore();
      continue;
    }

    const suffix = range.cloneRange();
    suffix.setStart(node, start + content.length);
    if (suffix.cloneContents().querySelector("img, audio, video, canvas")) {
      restore();
      return;
    }
    setTimeout(() => {
      if (selection.rangeCount && selection.getRangeAt(0) === copyRange) restore();
    }, 0);
    return;
  }
}
