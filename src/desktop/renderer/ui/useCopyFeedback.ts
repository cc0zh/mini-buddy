import { useCallback, useEffect, useRef, useState } from "react";

export function useCopyFeedback(durationMs = 1400): { copied: boolean; copy: (text: string) => void } {
	const [copied, setCopied] = useState(false);
	const timerRef = useRef<number | undefined>(undefined);

	useEffect(() => {
		return () => {
			if (timerRef.current !== undefined) {
				window.clearTimeout(timerRef.current);
			}
		};
	}, []);

	const copy = useCallback(
		(text: string) => {
			void navigator.clipboard?.writeText(text).then(() => {
				setCopied(true);
				if (timerRef.current !== undefined) {
					window.clearTimeout(timerRef.current);
				}
				timerRef.current = window.setTimeout(() => setCopied(false), durationMs);
			});
		},
		[durationMs],
	);

	return { copied, copy };
}
