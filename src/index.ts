#!/usr/bin/env node

/**
 * Strider Labs Starbucks MCP Server
 *
 * MCP server that gives AI agents the ability to search the Starbucks menu,
 * customize drinks and food, find nearby stores, manage a cart, place mobile
 * pickup orders, check Starbucks Rewards, and view order history.
 * https://striderlabs.ai
 */

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { StarbucksSession } from "./session.js";

const server = new Server(
  { name: "strider-starbucks", version: "0.1.0" },
  { capabilities: { tools: {} } }
);

// Singleton session
let session: StarbucksSession | null = null;

async function getSession(): Promise<StarbucksSession> {
  if (!session) {
    session = new StarbucksSession();
    await session.initialize();
  }
  return session;
}

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [
    // ── Auth & Status ──────────────────────────────────────────────────────
    {
      name: "starbucks_status",
      description:
        "Check connection status and whether you are logged in to Starbucks. Call this first to verify authentication before ordering.",
      inputSchema: { type: "object", properties: {} },
    },
    {
      name: "starbucks_login",
      description:
        "Authenticate with your Starbucks account using email and password. Required to place orders, access Starbucks Rewards, and view order history.",
      inputSchema: {
        type: "object",
        properties: {
          email: { type: "string", description: "Starbucks account email address" },
          password: { type: "string", description: "Starbucks account password" },
        },
        required: ["email", "password"],
      },
    },
    {
      name: "starbucks_logout",
      description:
        "Log out of Starbucks by clearing stored session cookies. Use this to reset authentication state.",
      inputSchema: { type: "object", properties: {} },
    },

    // ── Menu ──────────────────────────────────────────────────────────────
    {
      name: "search_menu",
      description:
        "Search the Starbucks menu by name, category, or dietary preferences. Returns matching drinks and food items with prices and calories.",
      inputSchema: {
        type: "object",
        properties: {
          query: {
            type: "string",
            description: "Search term (e.g., 'latte', 'cold brew', 'croissant', 'matcha')",
          },
          category: {
            type: "string",
            description:
              "Filter by category (e.g., 'Hot Coffees', 'Cold Coffees', 'Frappuccino', 'Teas', 'Refreshers', 'Bakery', 'Hot Breakfast', 'Snacks & Sweets')",
          },
          dietary: {
            type: "array",
            items: { type: "string" },
            description:
              "Filter by dietary preference (e.g., ['vegan', 'vegetarian', 'dairy-free', 'gluten-free'])",
          },
        },
      },
    },
    {
      name: "get_item_details",
      description:
        "Get full details for a menu item including all available customization options (size, milk type, syrups, shots, temperature, etc.).",
      inputSchema: {
        type: "object",
        properties: {
          itemId: {
            type: "string",
            description: "Item ID from search_menu results (e.g., 'hot-latte', 'cold-brew', 'frap-mocha')",
          },
        },
        required: ["itemId"],
      },
    },

    // ── Customization ─────────────────────────────────────────────────────
    {
      name: "customize_item",
      description:
        "Build a customized drink or food order. Specify the item and your customization choices. Call add_to_cart afterwards to add it to your cart.",
      inputSchema: {
        type: "object",
        properties: {
          itemId: {
            type: "string",
            description: "Item ID from search_menu results",
          },
          customizations: {
            type: "object",
            description:
              "Key-value pairs of customizations from get_item_details options. Examples: { \"size\": \"grande\", \"milk\": \"oat\", \"syrup\": \"vanilla\", \"shots\": \"triple\", \"temperature\": \"extra_hot\", \"whipped_cream\": \"no_whip\" }",
            additionalProperties: true,
          },
        },
        required: ["itemId"],
      },
    },

    // ── Cart ──────────────────────────────────────────────────────────────
    {
      name: "add_to_cart",
      description:
        "Add the currently customized item to your cart. Call customize_item first. Optionally specify quantity.",
      inputSchema: {
        type: "object",
        properties: {
          quantity: {
            type: "number",
            description: "Number of this item to add (default: 1)",
          },
        },
      },
    },
    {
      name: "view_cart",
      description:
        "View all items currently in your cart with customizations, quantities, and pricing. Also shows the selected pickup store.",
      inputSchema: { type: "object", properties: {} },
    },

    // ── Stores ────────────────────────────────────────────────────────────
    {
      name: "get_nearby_stores",
      description:
        "Find nearby Starbucks locations by address or zip code. Returns store names, addresses, hours, and supported features.",
      inputSchema: {
        type: "object",
        properties: {
          address: {
            type: "string",
            description:
              "Address, city, or zip code to search near (e.g., '94105', '123 Main St, San Francisco CA')",
          },
          radius: {
            type: "number",
            description: "Search radius in miles (default: 10)",
          },
        },
        required: ["address"],
      },
    },
    {
      name: "select_store",
      description:
        "Select the Starbucks store for mobile pickup. Must be called before placing an order.",
      inputSchema: {
        type: "object",
        properties: {
          storeId: {
            type: "string",
            description: "Store ID from get_nearby_stores results",
          },
        },
        required: ["storeId"],
      },
    },

    // ── Order ─────────────────────────────────────────────────────────────
    {
      name: "place_order",
      description:
        "Submit your cart as a mobile pickup order at the selected store. Set confirm=false to preview first, confirm=true to actually place it. Requires being logged in.",
      inputSchema: {
        type: "object",
        properties: {
          confirm: {
            type: "boolean",
            description:
              "Set true to place the order, false to preview only (default: false)",
          },
        },
      },
    },
    {
      name: "get_order_status",
      description:
        "Track the status of a Starbucks mobile order. Shows preparation status and estimated pickup time.",
      inputSchema: {
        type: "object",
        properties: {
          orderId: {
            type: "string",
            description:
              "Order ID to track. If omitted, shows the most recent order status.",
          },
        },
      },
    },

    // ── Rewards ───────────────────────────────────────────────────────────
    {
      name: "get_rewards",
      description:
        "Check your Starbucks Rewards Star balance, reward level (Green/Gold), and available rewards you can redeem. Requires being logged in.",
      inputSchema: { type: "object", properties: {} },
    },
    {
      name: "redeem_reward",
      description:
        "Apply a Starbucks Reward to your current cart. The reward will be used when you place the order.",
      inputSchema: {
        type: "object",
        properties: {
          rewardId: {
            type: "string",
            description: "Reward ID from get_rewards results",
          },
        },
        required: ["rewardId"],
      },
    },

    // ── History ───────────────────────────────────────────────────────────
    {
      name: "get_order_history",
      description:
        "View your past Starbucks mobile orders including items, customizations, store, and totals. Requires being logged in.",
      inputSchema: { type: "object", properties: {} },
    },
    {
      name: "reorder_favorite",
      description:
        "Quickly reorder from a past order — loads all items from a previous order back into your cart. Requires being logged in.",
      inputSchema: {
        type: "object",
        properties: {
          orderId: {
            type: "string",
            description: "Order ID from get_order_history to reorder",
          },
        },
        required: ["orderId"],
      },
    },
  ],
}));

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const { name, arguments: args } = request.params;
  const a = (args ?? {}) as Record<string, unknown>;

  const wrap = (result: unknown, isError = false) => ({
    content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }],
    ...(isError ? { isError: true } : {}),
  });

  try {
    const s = await getSession();

    switch (name) {
      case "starbucks_status":
        return wrap(await s.status());

      case "starbucks_login":
        return wrap(await s.login(a.email as string, a.password as string));

      case "starbucks_logout":
        return wrap(await s.logout());

      case "search_menu":
        return wrap(
          await s.searchMenu(
            a.query as string | undefined,
            a.category as string | undefined,
            a.dietary as string[] | undefined
          )
        );

      case "get_item_details":
        return wrap(await s.getItemDetails(a.itemId as string));

      case "customize_item":
        return wrap(
          await s.customizeItem(
            a.itemId as string,
            (a.customizations as Record<string, string | string[]>) ?? {}
          )
        );

      case "add_to_cart":
        return wrap(await s.addToCart((a.quantity as number) || 1));

      case "view_cart":
        return wrap(await s.viewCart());

      case "get_nearby_stores":
        return wrap(
          await s.getNearbyStores(
            a.address as string,
            a.radius as number | undefined
          )
        );

      case "select_store":
        return wrap(await s.selectStore(a.storeId as string));

      case "place_order":
        return wrap(await s.placeOrder((a.confirm as boolean) || false));

      case "get_order_status":
        return wrap(await s.getOrderStatus(a.orderId as string | undefined));

      case "get_rewards":
        return wrap(await s.getRewards());

      case "redeem_reward":
        return wrap(await s.redeemReward(a.rewardId as string));

      case "get_order_history":
        return wrap(await s.getOrderHistory());

      case "reorder_favorite":
        return wrap(await s.reorderFavorite(a.orderId as string));

      default:
        return wrap({ success: false, error: `Unknown tool: ${name}` }, true);
    }
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    return wrap({ success: false, error: msg }, true);
  }
});

// Cleanup on exit
async function shutdown() {
  if (session) {
    await session.close();
  }
  process.exit(0);
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error("Strider Starbucks MCP server running");
}

main().catch(console.error);
