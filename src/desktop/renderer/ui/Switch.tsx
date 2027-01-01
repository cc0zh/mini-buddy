interface SwitchProps {
	checked: boolean;
	disabled?: boolean;
	label: string;
	onChange: (next: boolean) => void;
}

export function Switch({ checked, disabled = false, label, onChange }: SwitchProps) {
	return (
		<button
			type="button"
			role="switch"
			aria-checked={checked}
			aria-label={label}
			disabled={disabled}
			className={`k-switch${checked ? " is-on" : ""}`}
			onClick={(e) => {
				e.stopPropagation();
				if (!disabled) onChange(!checked);
			}}
		>
			<span className="k-switch-thumb" aria-hidden="true" />
		</button>
	);
}
