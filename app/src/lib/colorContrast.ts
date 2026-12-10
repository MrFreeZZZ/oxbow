export const srgbLinear = Float64Array.from({ length: 256 }, (_, value) => {
  const channel = value / 255;
  return channel <= .04045 ? channel / 12.92 : ((channel + .055) / 1.055) ** 2.4;
});

export const rgbLuminance = (color: number) =>
  srgbLinear[color >>> 16] * .2126 + srgbLinear[(color >>> 8) & 255] * .7152 + srgbLinear[color & 255] * .0722;

export const contrast = (one: number, other: number) =>
  (Math.max(one, other) + .05) / (Math.min(one, other) + .05);
