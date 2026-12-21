// Match and highlight in the same disposable worker. A slow expression can be stopped.
export type RefMatch = [name: string, start: number, length: number];

self.onmessage = ({ data }: MessageEvent<{ query: string; names: string[] }>) => {
  const pattern = new RegExp(data.query, "i");
  const matches: RefMatch[] = [];
  for (const name of data.names) {
    const result = pattern.exec(name);
    if (result) matches.push([name, result.index, result[0].length]);
  }
  self.postMessage(matches);
};
