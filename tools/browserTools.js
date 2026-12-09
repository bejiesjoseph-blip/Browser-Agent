import {
  ValidationError,
  validateElementRef,
  validateFillValue,
  validatePublicUrl,
  validateReason,
  validateSafeKey,
  validateScrollAmount,
  validateScrollDirection,
  validateSelectValue,
  validateTabAction,
  validateTabRef
} from "../middleware/validation.js";

export const TOOL_NAMES = new Set([
  "open_website",
  "read_webpage",
  "click_element",
  "fill_field",
  "press_key",
  "scroll_page",
  "go_back",
  "go_forward",
  "select_option",
  "manage_tabs",
  "take_screenshot",
  "close_browser"
]);

export const toolDefinitions = [
  {
    type: "function",
    function: {
      name: "open_website",
      description:
        "Open a public HTTP or HTTPS website in the shared browser. Use this before reading or interacting with a page.",
      parameters: {
        type: "object",
        properties: {
          url: {
            type: "string",
            description: "Full public URL, for example https://example.com"
          }
        },
        required: ["url"]
      }
    }
  },
  {
    type: "function",
    function: {
      name: "read_webpage",
      description:
        "Read the currently open webpage as an accessibility snapshot with @eN element references. Use after opening a page or after the page changes.",
      parameters: {
        type: "object",
        properties: {},
        required: []
      }
    }
  },
  {
    type: "function",
    function: {
      name: "click_element",
      description:
        "Click one element using an @ref from the latest read_webpage snapshot. The user must approve this action before it runs.",
      parameters: {
        type: "object",
        properties: {
          ref: {
            type: "string",
            description: "Element reference from the latest snapshot, for example @e12"
          },
          reason: {
            type: "string",
            description: "Short explanation of why this click is needed"
          }
        },
        required: ["ref"]
      }
    }
  },
  {
    type: "function",
    function: {
      name: "fill_field",
      description:
        "Clear and fill one text input using an @ref from the latest snapshot. This never submits a form. Never use it for passwords, tokens, or financial data.",
      parameters: {
        type: "object",
        properties: {
          ref: {
            type: "string",
            description: "Element reference from the latest snapshot, for example @e8"
          },
          value: {
            type: "string",
            description: "Text to enter. Do not use passwords or sensitive credentials."
          }
        },
        required: ["ref", "value"]
      }
    }
  },
  {
    type: "function",
    function: {
      name: "press_key",
      description:
        "Press one safe key at the current focus. Allowed: Enter, Tab, Escape, Arrow keys, PageUp, PageDown, Home, End. Pressing Enter requires user approval.",
      parameters: {
        type: "object",
        properties: {
          key: {
            type: "string",
            description: "One of: Enter, Tab, Escape, ArrowUp, ArrowDown, ArrowLeft, ArrowRight, PageUp, PageDown, Home, End"
          },
          reason: {
            type: "string",
            description: "Short explanation of why this key press is needed"
          }
        },
        required: ["key"]
      }
    }
  },
  {
    type: "function",
    function: {
      name: "scroll_page",
      description:
        "Scroll the current webpage. Use after reading the page when content may be below the fold. Does not click or submit anything.",
      parameters: {
        type: "object",
        properties: {
          direction: {
            type: "string",
            enum: ["up", "down", "left", "right"],
            description: "Scroll direction"
          },
          amount: {
            type: "number",
            description: "Pixels to scroll (100-2000). Default 500."
          }
        },
        required: ["direction"]
      }
    }
  },
  {
    type: "function",
    function: {
      name: "go_back",
      description: "Navigate back to the previous page in browser history. Read the page after navigating.",
      parameters: {
        type: "object",
        properties: {},
        required: []
      }
    }
  },
  {
    type: "function",
    function: {
      name: "go_forward",
      description: "Navigate forward in browser history. Read the page after navigating.",
      parameters: {
        type: "object",
        properties: {},
        required: []
      }
    }
  },
  {
    type: "function",
    function: {
      name: "select_option",
      description:
        "Select an option in a dropdown/select element using an @ref from the latest read_webpage snapshot. Does not submit forms.",
      parameters: {
        type: "object",
        properties: {
          ref: {
            type: "string",
            description: "Element reference from the latest snapshot, for example @e5"
          },
          value: {
            type: "string",
            description: "Option value or visible label to select"
          }
        },
        required: ["ref", "value"]
      }
    }
  },
  {
    type: "function",
    function: {
      name: "manage_tabs",
      description:
        "Manage browser tabs. Actions: list (show tabs), new (open a new tab, optional url), switch (switch to tab_ref like t1), close (close tab_ref or current tab).",
      parameters: {
        type: "object",
        properties: {
          action: {
            type: "string",
            enum: ["list", "new", "switch", "close"],
            description: "Tab action to perform"
          },
          url: {
            type: "string",
            description: "For action=new only: public URL to open in the new tab"
          },
          tab_ref: {
            type: "string",
            description: "For action=switch or close: tab id like t1 (from list)"
          }
        },
        required: ["action"]
      }
    }
  },
  {
    type: "function",
    function: {
      name: "take_screenshot",
      description: "Capture a screenshot of the current browser page and show it to the user.",
      parameters: {
        type: "object",
        properties: {},
        required: []
      }
    }
  },
  {
    type: "function",
    function: {
      name: "close_browser",
      description: "Close the active browser session. Only use when the user asks to close the browser.",
      parameters: {
        type: "object",
        properties: {},
        required: []
      }
    }
  }
];

function invalidArguments(message) {
  return new ValidationError(message, { code: "invalid_tool_arguments" });
}

/**
 * Validates and normalizes one model-requested tool call.
 * Returns only the arguments the executor understands.
 */
export async function validateToolCall(name, rawArgs) {
  if (typeof name !== "string" || !TOOL_NAMES.has(name)) {
    throw new ValidationError(
      `Unknown tool "${String(name || "").slice(0, 60)}". Available tools: ${[...TOOL_NAMES].join(", ")}.`,
      { code: "unknown_tool" }
    );
  }

  const args =
    rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs) ? rawArgs : {};

  switch (name) {
    case "open_website": {
      const validated = await validatePublicUrl(args.url);
      return { url: validated.url };
    }

    case "read_webpage":
    case "take_screenshot":
    case "close_browser":
    case "go_back":
    case "go_forward":
      return {};

    case "click_element": {
      return {
        ref: validateElementRef(args.ref),
        reason: validateReason(args.reason)
      };
    }

    case "fill_field": {
      return {
        ref: validateElementRef(args.ref),
        value: validateFillValue(args.value)
      };
    }

    case "press_key": {
      return {
        key: validateSafeKey(args.key),
        reason: validateReason(args.reason)
      };
    }

    case "scroll_page": {
      return {
        direction: validateScrollDirection(args.direction),
        amount: validateScrollAmount(args.amount)
      };
    }

    case "select_option": {
      return {
        ref: validateElementRef(args.ref),
        value: validateSelectValue(args.value)
      };
    }

    case "manage_tabs": {
      const action = validateTabAction(args.action);
      const result = { action };

      if (action === "new") {
        if (args.url !== undefined && args.url !== null && String(args.url).trim() !== "") {
          const validated = await validatePublicUrl(args.url);
          result.url = validated.url;
        } else {
          result.url = null;
        }
      }

      if (action === "switch") {
        result.tab_ref = validateTabRef(args.tab_ref);
      }

      if (action === "close") {
        result.tab_ref =
          args.tab_ref === undefined || args.tab_ref === null || String(args.tab_ref).trim() === ""
            ? null
            : validateTabRef(args.tab_ref);
      }

      if (action === "list") {
        // no extra args
      }

      return result;
    }

    default:
      throw invalidArguments("Unsupported tool.");
  }
}

/**
 * The hard-coded approval policy. The model cannot opt out of these checks.
 */
export function getConfirmationPolicy(name, args) {
  if (name === "click_element") {
    return {
      required: true,
      risk:
        "Clicks can navigate, submit a form, send a message, make a purchase, delete data, or change account settings.",
      summary: `Click element ${args.ref || ""}`.trim()
    };
  }

  if (name === "press_key" && args.key === "Enter") {
    return {
      required: true,
      risk: "Pressing Enter can submit a form or send a message.",
      summary: "Press Enter"
    };
  }

  return { required: false, risk: "", summary: "" };
}

export function getToolLabel(name) {
  const labels = {
    open_website: "Open website",
    read_webpage: "Read webpage",
    click_element: "Click element",
    fill_field: "Fill field",
    press_key: "Press key",
    scroll_page: "Scroll page",
    go_back: "Go back",
    go_forward: "Go forward",
    select_option: "Select option",
    manage_tabs: "Manage tabs",
    take_screenshot: "Take screenshot",
    close_browser: "Close browser"
  };
  return labels[name] || name;
}
