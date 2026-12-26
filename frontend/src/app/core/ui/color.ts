/** Small color helpers for the appearance settings: parsing and contrast. No dependencies. */
export type Rgb = [number, number, number];

const HEX = /^#([0-9a-f]{3,8})$/i;

/** Browser-resolved color (names, hsl(), ...). Returns null when the browser does not know the value. */
function resolveInBrowser(value: string): Rgb | null {
	if (typeof document === 'undefined' || !document.body) return null;
	const probe = document.createElement('span');
	probe.style.color = '';
	probe.style.color = value;
	if (probe.style.color === '') return null; // the browser rejected the value
	document.body.append(probe);
	const resolved = getComputedStyle(probe).color;
	probe.remove();
	return parseRgbFunction(resolved);
}

function parseRgbFunction(text: string): Rgb | null {
	const match = /^rgba?\(\s*([\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)/i.exec(text.trim());
	return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null;
}

export function toRgb(value: string): Rgb | null {
	const text = value.trim();
	const hex = HEX.exec(text);
	if (hex) {
		let digits = hex[1];
		if (digits.length === 3 || digits.length === 4) digits = [...digits].map((char) => char + char).join('');
		if (digits.length !== 6 && digits.length !== 8) return null;
		return [0, 2, 4].map((index) => Number.parseInt(digits.slice(index, index + 2), 16)) as Rgb;
	}
	return parseRgbFunction(text) ?? resolveInBrowser(text);
}

/** WCAG relative luminance, 0 (black) .. 1 (white). */
export function luminance([r, g, b]: Rgb): number {
	const channel = (value: number): number => {
		const unit = value / 255;
		return unit <= 0.03928 ? unit / 12.92 : ((unit + 0.055) / 1.055) ** 2.4;
	};
	return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
}

/** True when light text reads better on this color than dark text does (the usual 0.179 crossover). */
export function prefersLightText(value: string): boolean {
	const rgb = toRgb(value);
	return rgb !== null && luminance(rgb) < 0.179;
}
