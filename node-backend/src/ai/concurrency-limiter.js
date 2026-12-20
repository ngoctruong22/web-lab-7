/** Keeps one user (and the whole service) from queueing unlimited requests on a single local model. */
export class ConcurrencyLimiter {
	constructor({ perUser = 2, total = 6 } = {}) {
		this.perUser = perUser;
		this.total = total;
		this.byUser = new Map();
		this.active = 0;
	}

	/** @returns {() => void} release function; throws a 429 error when over a limit */
	acquire(user) {
		const mine = this.byUser.get(user) ?? 0;
		if (mine >= this.perUser || this.active >= this.total) {
			throw Object.assign(new Error('Too many requests are being processed. Wait for the current answer to finish.'), { statusCode: 429 });
		}
		this.byUser.set(user, mine + 1);
		this.active += 1;
		let released = false;
		return () => {
			if (released) return;
			released = true;
			this.active -= 1;
			const left = (this.byUser.get(user) ?? 1) - 1;
			if (left <= 0) this.byUser.delete(user);
			else this.byUser.set(user, left);
		};
	}
}
