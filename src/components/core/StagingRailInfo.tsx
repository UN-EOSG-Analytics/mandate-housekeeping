"use client";

import { Info } from "lucide-react";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { STAGING_POPOVER_TEXT } from "@/lib/deployment/marks";

/** The rail's information button: Escape closes it and returns focus. */
export function StagingRailInfo() {
  return (
    <Popover>
      <PopoverTrigger
        aria-label="About this staging site"
        className="inline-flex h-6 w-6 items-center justify-center rounded-full text-black hover:bg-amber-300 focus-visible:ring-2 focus-visible:ring-black focus-visible:outline-none"
      >
        <Info className="h-4 w-4" aria-hidden="true" />
      </PopoverTrigger>
      <PopoverContent className="w-80 text-sm leading-relaxed text-black">
        {STAGING_POPOVER_TEXT}
      </PopoverContent>
    </Popover>
  );
}
