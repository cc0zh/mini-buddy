import { Switch as SwitchPrimitive } from "@base-ui/react/switch";
import { cn } from "@/lib/utils.ts";

export type SwitchProps = Omit<SwitchPrimitive.Root.Props, "className"> & {
	className?: string;
	size?: "sm" | "default";
};

function Switch({ className, size = "default", render, nativeButton = true, ...props }: SwitchProps) {
	return (
		<SwitchPrimitive.Root
			data-slot="switch"
			data-size={size}
			nativeButton={nativeButton}
			render={render ?? <button type="button" />}
			className={cn(
				"peer group/switch relative inline-flex shrink-0 cursor-pointer items-center rounded-full border border-border-strong bg-accent transition-colors outline-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/35 disabled:cursor-not-allowed disabled:opacity-50 data-checked:border-control data-checked:bg-control data-[size=default]:h-[19px] data-[size=default]:w-[34px] data-[size=sm]:h-4 data-[size=sm]:w-7",
				className,
			)}
			{...props}
		>
			<SwitchPrimitive.Thumb
				data-slot="switch-thumb"
				className="pointer-events-none block rounded-full bg-white shadow-xs ring-0 transition-transform group-data-[size=default]/switch:size-3.5 group-data-[size=sm]/switch:size-3 group-data-[size=default]/switch:translate-x-0.5 group-data-[size=default]/switch:data-checked:translate-x-[16px] group-data-[size=sm]/switch:translate-x-0.5 group-data-[size=sm]/switch:data-checked:translate-x-[13px]"
			/>
		</SwitchPrimitive.Root>
	);
}

export { Switch };
