/**
 * The candidates closest to `word` by edit distance, the fewest characters added, removed or
 * changed to make one the other: every one at the least distance, where that is within a quarter
 * of `word`'s length, or two, so a mistyped id finds the one meant, and one typed from nothing
 * like any finds none. None where `word` is among them.
 */
export function closest(word: string, candidates: string[]): string[] {
	if (candidates.includes(word)) {
		return [];
	}
	const within = Math.max(2, Math.floor(word.length / 4));
	const distances = candidates.map((candidate) => ({candidate, distance: editDistance(word, candidate)}));
	const least = Math.min(...distances.map(({distance}) => distance));
	if (least > within) {
		return [];
	}
	return distances.filter(({distance}) => distance === least).map(({candidate}) => candidate);
}

// Levenshtein's distance, a row of the table at a time.
function editDistance(a: string, b: string): number {
	let previous = Array.from({length: b.length + 1}, (_, index) => index);
	for (let i = 1; i <= a.length; i++) {
		const current = [i];
		for (let j = 1; j <= b.length; j++) {
			const substitution = (previous[j - 1] ?? 0) + (a[i - 1] === b[j - 1] ? 0 : 1);
			current.push(Math.min((previous[j] ?? 0) + 1, (current[j - 1] ?? 0) + 1, substitution));
		}
		previous = current;
	}
	return previous[b.length] ?? 0;
}
