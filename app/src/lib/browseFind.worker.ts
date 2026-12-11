import { scanBrowseMatches, type BrowseMatchIndex } from "./browseTree";

export type BrowseFindRequest = { id: number; text?: string; query: string; matchCase: boolean };
export type BrowseFindResult = BrowseMatchIndex & { id: number };

let text = "";
let id = 0;
let scan: ReturnType<typeof scanBrowseMatches> | undefined;
let scheduled = false;
const channel = new MessageChannel();

function schedule() {
  if (scheduled) return;
  scheduled = true;
  channel.port2.postMessage(null);
}

channel.port1.onmessage = () => {
  scheduled = false;
  if (!scan) return;
  const result = scan.next();
  if (result.done) {
    scan = undefined;
    const message: BrowseFindResult = { id, ...result.value };
    self.postMessage(message, { transfer: [message.blocks.buffer as ArrayBuffer] });
  } else schedule();
};

self.onmessage = (event: MessageEvent<BrowseFindRequest>) => {
  const request = event.data;
  if (request.text !== undefined) text = request.text;
  id = request.id;
  scan = request.query ? scanBrowseMatches(text, request.query, request.matchCase) : undefined;
  if (scan) schedule();
};
