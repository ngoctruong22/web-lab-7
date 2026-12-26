import { luminance, prefersLightText, toRgb } from './color';

describe('color helpers', () => {
	it('parses hex in every length and rgb()', () => {
		expect(toRgb('#fff')).toEqual([255, 255, 255]);
		expect(toRgb('#0d1117')).toEqual([13, 17, 23]);
		expect(toRgb('#0d1117cc')).toEqual([13, 17, 23]);
		expect(toRgb('rgb(10, 20, 30)')).toEqual([10, 20, 30]);
		expect(toRgb('rgba(10 20 30 / 0.5)')).toEqual([10, 20, 30]);
		expect(toRgb('#12')).toBeNull();
	});

	it('luminance runs from black (0) to white (1)', () => {
		expect(luminance([0, 0, 0])).toBe(0);
		expect(luminance([255, 255, 255])).toBeCloseTo(1, 5);
		expect(luminance([128, 128, 128])).toBeGreaterThan(0.2);
	});

	it('chooses light text on dark colors and dark text on light colors', () => {
		for (const dark of ['#000000', '#101820', '#1a237e', 'rgb(20, 20, 40)']) expect(prefersLightText(dark), dark).toBe(true);
		for (const light of ['#ffffff', '#f6f8fa', '#ffeb3b', 'rgb(240, 240, 200)']) expect(prefersLightText(light), light).toBe(false);
	});
});
