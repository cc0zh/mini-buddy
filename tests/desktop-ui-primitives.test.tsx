import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Badge, badgeVariants } from "@/components/ui/badge.tsx";
import { Button, buttonVariants } from "@/components/ui/button.tsx";
import {
	Card,
	CardAction,
	CardContent,
	CardDescription,
	CardFooter,
	CardHeader,
	CardTitle,
} from "@/components/ui/card.tsx";
import { Input } from "@/components/ui/input.tsx";
import { Kbd, KbdGroup } from "@/components/ui/kbd.tsx";
import { ScrollArea } from "@/components/ui/scroll-area.tsx";
import { Separator } from "@/components/ui/separator.tsx";
import { Switch } from "@/components/ui/switch.tsx";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs.tsx";
import { Textarea } from "@/components/ui/textarea.tsx";
import { cn } from "@/lib/utils.ts";

describe("renderer lib/utils cn()", () => {
	it("merges conditional classes and resolves Tailwind utility conflicts", () => {
		expect(cn("px-2 py-1", false && "hidden", "px-4")).toBe("py-1 px-4");
		expect(cn("text-muted-foreground", undefined, null, "text-foreground")).toBe("text-foreground");
	});
});

describe("shadcn/ui clean-room primitives", () => {
	it("renders Button with cva variants, default type=button, and className merging", () => {
		const html = renderToStaticMarkup(
			<Button variant="accent" size="sm" className="px-5">
				Send
			</Button>,
		);
		expect(html).toContain('data-slot="button"');
		expect(html).toContain('type="button"');
		expect(html).toContain("bg-control");
		expect(html).toContain("px-5");
		expect(html).not.toContain("px-2.5");
		expect(buttonVariants({ variant: "destructive", size: "icon" })).toContain("bg-destructive");
	});

	it("renders Badge, Input, Textarea, Kbd, Separator, and Card with data-slot and merged classes", () => {
		const badgeHtml = renderToStaticMarkup(
			<Badge variant="success" className="uppercase">
				OK
			</Badge>,
		);
		expect(badgeHtml).toContain('data-slot="badge"');
		expect(badgeHtml).toContain("text-success");
		expect(badgeHtml).toContain("uppercase");
		expect(badgeVariants({ variant: "warning" })).toContain("text-warning");

		const inputHtml = renderToStaticMarkup(<Input placeholder="Search" className="h-9" />);
		expect(inputHtml).toContain('data-slot="input"');
		expect(inputHtml).toContain("h-9");
		expect(inputHtml).not.toContain("h-8");

		const textareaHtml = renderToStaticMarkup(<Textarea rows={3} className="min-h-20" />);
		expect(textareaHtml).toContain('data-slot="textarea"');
		expect(textareaHtml).toContain("min-h-20");

		const kbdHtml = renderToStaticMarkup(
			<KbdGroup>
				<Kbd>Ctrl</Kbd>
				<Kbd>K</Kbd>
			</KbdGroup>,
		);
		expect(kbdHtml).toContain('data-slot="kbd-group"');
		expect(kbdHtml).toContain('data-slot="kbd"');

		const sepHtml = renderToStaticMarkup(<Separator orientation="vertical" />);
		expect(sepHtml).toContain('data-slot="separator"');
		expect(sepHtml).toContain('data-orientation="vertical"');

		const cardHtml = renderToStaticMarkup(
			<Card>
				<CardHeader>
					<CardTitle>Title</CardTitle>
					<CardDescription>Desc</CardDescription>
					<CardAction>Act</CardAction>
				</CardHeader>
				<CardContent>Body</CardContent>
				<CardFooter>Foot</CardFooter>
			</Card>,
		);
		expect(cardHtml).toContain('data-slot="card"');
		expect(cardHtml).toContain('data-slot="card-title"');
		expect(cardHtml).toContain('data-slot="card-footer"');
	});

	it("renders @base-ui/react Switch, Tabs, and ScrollArea cleanly", () => {
		const switchHtml = renderToStaticMarkup(<Switch defaultChecked aria-label="Toggle" />);
		expect(switchHtml).toContain("<button");
		expect(switchHtml).toContain('role="switch"');
		expect(switchHtml).toContain('data-slot="switch"');
		expect(switchHtml).toContain('data-slot="switch-thumb"');
		expect(switchHtml).toContain("data-checked");

		const tabsHtml = renderToStaticMarkup(
			<Tabs defaultValue="a">
				<TabsList>
					<TabsTrigger value="a">Tab A</TabsTrigger>
					<TabsTrigger value="b">Tab B</TabsTrigger>
				</TabsList>
				<TabsContent value="a">Panel A</TabsContent>
				<TabsContent value="b">Panel B</TabsContent>
			</Tabs>,
		);
		expect(tabsHtml).toContain('data-slot="tabs"');
		expect(tabsHtml).toContain('data-slot="tabs-list"');
		expect(tabsHtml).toContain('data-slot="tabs-trigger"');
		expect(tabsHtml).toContain("Panel A");

		const scrollHtml = renderToStaticMarkup(
			<ScrollArea className="h-32">
				<div>Scrollable content</div>
			</ScrollArea>,
		);
		expect(scrollHtml).toContain('data-slot="scroll-area"');
		expect(scrollHtml).toContain('data-slot="scroll-area-viewport"');
		expect(scrollHtml).toContain("Scrollable content");
	});
});
