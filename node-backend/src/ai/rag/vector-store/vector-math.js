/** Returns a unit-length copy; cosine similarity is then a plain dot product. */
export function normalize(vector) {
	let norm = 0;
	for (let i = 0; i < vector.length; i += 1) norm += vector[i] * vector[i];
	norm = Math.sqrt(norm);
	const result = new Float32Array(vector.length);
	if (norm === 0) return result;
	for (let i = 0; i < vector.length; i += 1) result[i] = vector[i] / norm;
	return result;
}

export function dot(a, b) {
	let sum = 0;
	for (let i = 0; i < a.length; i += 1) sum += a[i] * b[i];
	return sum;
}
