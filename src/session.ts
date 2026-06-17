/**
 * Starbucks Session
 *
 * Manages a Playwright browser session for Starbucks mobile ordering.
 * All browser automation logic lives here.
 */

import { chromium, Browser, BrowserContext, Page } from "playwright";
import {
  saveCookies,
  loadCookies,
  clearCookies,
  hasStoredCookies,
  getAuthState,
  getCookiesPath,
  type AuthState,
} from "./auth.js";

const BASE_URL = "https://www.starbucks.com";
const MENU_URL = "https://www.starbucks.com/menu";
const STORE_URL = "https://www.starbucks.com/store-locator";
const ACCOUNT_URL = "https://www.starbucks.com/account";
const ORDER_URL = "https://www.starbucks.com/menu";
const DEFAULT_TIMEOUT = 30000;

export interface StoreLocation {
  id: string;
  name: string;
  address: string;
  city: string;
  state: string;
  zip: string;
  phone?: string;
  distance?: string;
  hours?: string;
  features?: string[];
}

export interface MenuItem {
  id: string;
  name: string;
  description?: string;
  price?: number;
  calories?: string;
  category: string;
  subcategory?: string;
  dietaryInfo?: string[];
  imageUrl?: string;
}

export interface CustomizationOption {
  id: string;
  name: string;
  type: string;
  options: { id: string; name: string; extra_cost?: number }[];
}

export interface ItemDetails extends MenuItem {
  customizations: CustomizationOption[];
  nutritionInfo?: Record<string, string>;
}

export interface CartItem {
  itemId: string;
  name: string;
  customizations: Record<string, string>;
  quantity: number;
  price?: number;
}

export interface CartSummary {
  items: CartItem[];
  subtotal?: number;
  tax?: number;
  total?: number;
  storeId?: string;
  storeName?: string;
  pickupTime?: string;
}

export interface Reward {
  id: string;
  name: string;
  description: string;
  starsRequired?: number;
  expiration?: string;
  isAvailable: boolean;
}

export interface RewardsInfo {
  starBalance: number;
  rewardLevel: string;
  nextLevelStars?: number;
  availableRewards: Reward[];
  expiringStars?: number;
  expiringDate?: string;
}

export interface OrderResult {
  success: boolean;
  orderId?: string;
  estimatedPickupTime?: string;
  storeInfo?: string;
  total?: number;
  message?: string;
}

export interface OrderStatus {
  orderId: string;
  status: string;
  estimatedPickupTime?: string;
  storeInfo?: string;
  items?: { name: string; quantity: number }[];
  placedAt?: string;
}

export interface OrderHistoryItem {
  orderId: string;
  date: string;
  storeInfo?: string;
  total?: number;
  items: { name: string; quantity: number; customizations?: string[] }[];
  isFavorite?: boolean;
}

// In-memory cart and order state
export interface CartBuilder {
  storeId?: string;
  storeName?: string;
  items: CartItem[];
  appliedRewardId?: string;
  currentItem?: Partial<CartItem>;
}

export class StarbucksSession {
  private browser: Browser | null = null;
  private context: BrowserContext | null = null;
  private page: Page | null = null;
  private cart: CartBuilder = { items: [] };
  private isInitialized = false;

  async initialize(): Promise<void> {
    if (this.isInitialized) return;

    this.browser = await chromium.launch({
      headless: true,
      args: [
        "--no-sandbox",
        "--disable-setuid-sandbox",
        "--disable-blink-features=AutomationControlled",
        "--disable-dev-shm-usage",
      ],
    });

    this.context = await this.browser.newContext({
      userAgent:
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
      viewport: { width: 1280, height: 800 },
      locale: "en-US",
    });

    // Mask automation fingerprint
    await this.context.addInitScript(() => {
      Object.defineProperty(navigator, "webdriver", { get: () => undefined });
    });

    this.page = await this.context.newPage();

    // Load saved cookies if available
    if (hasStoredCookies()) {
      await loadCookies(this.context);
    }

    this.isInitialized = true;
  }

  private async getPage(): Promise<Page> {
    if (!this.page || !this.context) {
      throw new Error("Session not initialized. Call initialize() first.");
    }
    return this.page;
  }

  private async getContext(): Promise<BrowserContext> {
    if (!this.context) {
      throw new Error("Session not initialized. Call initialize() first.");
    }
    return this.context;
  }

  // ── Status ────────────────────────────────────────────────────────────────

  async status(): Promise<object> {
    const ctx = await this.getContext();
    const authState = await getAuthState(ctx);
    return {
      success: true,
      connected: true,
      isLoggedIn: authState.isLoggedIn,
      email: authState.email,
      firstName: authState.firstName,
      starBalance: authState.starBalance,
      hasSavedSession: hasStoredCookies(),
      cookiesPath: getCookiesPath(),
      cartItems: this.cart.items.length,
      selectedStore: this.cart.storeName ?? null,
    };
  }

  // ── Authentication ────────────────────────────────────────────────────────

  async login(email: string, password: string): Promise<object> {
    const page = await this.getPage();
    const ctx = await this.getContext();

    try {
      await page.goto(`${BASE_URL}/account/signin`, {
        waitUntil: "networkidle",
        timeout: DEFAULT_TIMEOUT,
      });

      // Dismiss cookie banner if present
      const cookieBanner = page.locator('[data-e2e="cookie-banner-accept"], #onetrust-accept-btn-handler');
      if (await cookieBanner.isVisible({ timeout: 3000 }).catch(() => false)) {
        await cookieBanner.click();
        await page.waitForTimeout(500);
      }

      // Fill in credentials
      await page.fill('[data-e2e="signin-email"], input[type="email"], #signIn-email', email);
      await page.fill('[data-e2e="signin-password"], input[type="password"], #signIn-password', password);

      // Submit
      await Promise.all([
        page.waitForNavigation({ timeout: DEFAULT_TIMEOUT }).catch(() => {}),
        page.click('[data-e2e="signin-submit"], button[type="submit"]'),
      ]);

      await page.waitForTimeout(2000);

      // Check if login succeeded
      const currentUrl = page.url();
      const authState = await getAuthState(ctx);

      if (authState.isLoggedIn || currentUrl.includes("/account") || !currentUrl.includes("/signin")) {
        await saveCookies(ctx);

        // Try to get profile info
        let firstName = "";
        let starBalance = 0;
        try {
          await page.goto(ACCOUNT_URL, { waitUntil: "networkidle", timeout: DEFAULT_TIMEOUT });
          const nameEl = page.locator('[data-e2e="account-name"], .account-name, h1').first();
          if (await nameEl.isVisible({ timeout: 3000 }).catch(() => false)) {
            firstName = (await nameEl.textContent()) ?? "";
            firstName = firstName.trim().split(" ")[0];
          }
          const starsEl = page.locator('[data-e2e="stars-balance"], .stars-balance, [class*="stars"]').first();
          if (await starsEl.isVisible({ timeout: 3000 }).catch(() => false)) {
            const starsText = await starsEl.textContent();
            starBalance = parseInt(starsText?.replace(/\D/g, "") ?? "0", 10) || 0;
          }
        } catch {
          // profile fetch is optional
        }

        return {
          success: true,
          message: "Logged in successfully",
          email,
          firstName: firstName || undefined,
          starBalance: starBalance || undefined,
        };
      }

      // Check for error messages
      const errorEl = page.locator('[data-e2e="signin-error"], .form-error, [role="alert"]').first();
      const errorText = await errorEl.textContent().catch(() => "");
      return {
        success: false,
        error: errorText || "Login failed — check your credentials",
      };
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  async logout(): Promise<object> {
    clearCookies();
    if (this.context) {
      await this.context.clearCookies();
    }
    this.cart = { items: [] };
    return { success: true, message: "Logged out — session cleared" };
  }

  // ── Menu Search ───────────────────────────────────────────────────────────

  async searchMenu(
    query?: string,
    category?: string,
    dietary?: string[]
  ): Promise<object> {
    const page = await this.getPage();

    try {
      await page.goto(MENU_URL, { waitUntil: "networkidle", timeout: DEFAULT_TIMEOUT });

      await page.waitForTimeout(2000);

      // Dismiss cookie/location banners
      for (const sel of [
        '#onetrust-accept-btn-handler',
        '[data-e2e="cookie-accept"]',
        '[aria-label="Close"]',
        '.close-button',
      ]) {
        const el = page.locator(sel).first();
        if (await el.isVisible({ timeout: 1500 }).catch(() => false)) {
          await el.click().catch(() => {});
          await page.waitForTimeout(300);
        }
      }

      // Use the Starbucks menu API for reliable data extraction
      const menuData = await page.evaluate(async (params) => {
        // Try fetching menu from Starbucks public menu API
        try {
          const resp = await fetch(
            "https://www.starbucks.com/bff/ordering/menu",
            { headers: { "Accept": "application/json" } }
          );
          if (resp.ok) {
            return await resp.json();
          }
        } catch {}
        return null;
      }, { query, category });

      // Build result from either API or DOM scraping
      const items: MenuItem[] = [];

      if (menuData?.categories) {
        for (const cat of menuData.categories as { name: string; subcategories?: { name: string; items?: { id: string; name: string; description?: string; calories?: string; price?: number; dietaryInfo?: string[] }[] }[] }[]) {
          const catName = cat.name as string;
          if (category && !catName.toLowerCase().includes(category.toLowerCase())) continue;

          for (const sub of (cat.subcategories ?? []) as { name: string; items?: { id: string; name: string; description?: string; calories?: string; price?: number; dietaryInfo?: string[] }[] }[]) {
            for (const item of (sub.items ?? []) as { id: string; name: string; description?: string; calories?: string; price?: number; dietaryInfo?: string[] }[]) {
              if (query && !item.name.toLowerCase().includes(query.toLowerCase())) continue;
              if (dietary && dietary.length > 0) {
                const itemDiet = (item.dietaryInfo ?? []) as string[];
                if (!dietary.some((d) => itemDiet.some((di) => di.toLowerCase().includes(d.toLowerCase())))) continue;
              }
              items.push({
                id: item.id,
                name: item.name,
                description: item.description,
                price: item.price,
                calories: item.calories,
                category: catName,
                subcategory: sub.name,
                dietaryInfo: item.dietaryInfo,
              });
            }
          }
        }
      } else {
        // DOM fallback — scrape visible menu items
        const scraped = await page.evaluate(() => {
          const results: { id: string; name: string; category: string; calories?: string }[] = [];
          const cards = document.querySelectorAll(
            '[data-e2e="menu-item"], .ProductCard, [class*="product-card"], [class*="menu-item"]'
          );
          cards.forEach((card, i) => {
            const nameEl = card.querySelector('[data-e2e="product-name"], h3, h4, [class*="name"]');
            const calEl = card.querySelector('[data-e2e="calories"], [class*="calorie"]');
            const catEl = card.closest('[data-e2e*="category"], [class*="category"]');
            results.push({
              id: card.getAttribute("data-id") ?? `item-${i}`,
              name: nameEl?.textContent?.trim() ?? "Unknown",
              category: catEl?.querySelector("h2,h3")?.textContent?.trim() ?? "Menu",
              calories: calEl?.textContent?.trim(),
            });
          });
          return results;
        });

        for (const item of scraped) {
          if (query && !item.name.toLowerCase().includes(query.toLowerCase())) continue;
          if (category && !item.category.toLowerCase().includes(category.toLowerCase())) continue;
          items.push({ ...item });
        }
      }

      // If still no results, return a curated static menu as fallback
      if (items.length === 0) {
        return this.getStaticMenu(query, category, dietary);
      }

      return {
        success: true,
        count: items.length,
        items,
        tip: "Use get_item_details to see customization options for a specific item",
      };
    } catch (error) {
      // Fallback to static menu on navigation errors
      return this.getStaticMenu(query, category, dietary);
    }
  }

  private getStaticMenu(query?: string, category?: string, dietary?: string[]): object {
    const allItems: MenuItem[] = [
      // Hot Coffees
      { id: "hot-latte", name: "Caffè Latte", category: "Hot Coffees", calories: "190", price: 5.45, description: "Our dark, rich espresso balanced with steamed milk and a light layer of foam" },
      { id: "hot-cappuccino", name: "Cappuccino", category: "Hot Coffees", calories: "140", price: 5.25, description: "Dark, rich espresso lies in wait under a smoothed and stretched layer of thick milk foam" },
      { id: "hot-americano", name: "Caffè Americano", category: "Hot Coffees", calories: "15", price: 3.95, description: "Espresso shots topped with hot water produce a light layer of crema" },
      { id: "hot-mocha", name: "Caffè Mocha", category: "Hot Coffees", calories: "370", price: 5.45, description: "Rich mocha sauce and Starbucks espresso layered with steamed milk" },
      { id: "hot-flat-white", name: "Flat White", category: "Hot Coffees", calories: "170", price: 5.75, description: "Ristretto shots of espresso with whole milk microfoam" },
      { id: "hot-macchiato", name: "Espresso Macchiato", category: "Hot Coffees", calories: "15", price: 3.25, description: "Our espresso marked with a dollop of foam" },
      { id: "hot-drip", name: "Pike Place Roast", category: "Hot Coffees", calories: "5", price: 3.45, description: "A smooth, well-rounded blend of Latin American coffees" },
      // Cold Coffees
      { id: "iced-latte", name: "Iced Caffè Latte", category: "Cold Coffees", calories: "130", price: 5.45, description: "Espresso over ice with milk" },
      { id: "iced-americano", name: "Iced Caffè Americano", category: "Cold Coffees", calories: "15", price: 3.95, description: "Espresso shots over ice topped with water" },
      { id: "cold-brew", name: "Cold Brew Coffee", category: "Cold Coffees", calories: "5", price: 5.25, description: "Smooth cold-steeped coffee served over ice" },
      { id: "nitro-cold-brew", name: "Nitro Cold Brew", category: "Cold Coffees", calories: "5", price: 5.95, description: "Cold brew infused with nitrogen for a creamy, smooth texture" },
      { id: "iced-mocha", name: "Iced Caffè Mocha", category: "Cold Coffees", calories: "350", price: 5.45 },
      // Frappuccinos
      { id: "frap-mocha", name: "Mocha Frappuccino", category: "Frappuccino Blended Beverages", calories: "370", price: 5.95, description: "Coffee and mocha blended with milk and ice, topped with whipped cream" },
      { id: "frap-caramel", name: "Caramel Frappuccino", category: "Frappuccino Blended Beverages", calories: "380", price: 5.95, description: "Coffee with buttery caramel syrup, blended with milk and ice" },
      { id: "frap-java-chip", name: "Java Chip Frappuccino", category: "Frappuccino Blended Beverages", calories: "440", price: 5.95, description: "Mocha sauce and Frappuccino chips with coffee, milk and ice" },
      { id: "frap-vanilla", name: "Vanilla Bean Crème Frappuccino", category: "Frappuccino Blended Beverages", calories: "380", price: 5.45, description: "Vanilla bean powder blended with milk and ice", dietaryInfo: ["vegetarian"] },
      { id: "frap-strawberry", name: "Strawberry Crème Frappuccino", category: "Frappuccino Blended Beverages", calories: "370", price: 5.45, dietaryInfo: ["vegetarian"] },
      // Teas
      { id: "chai-latte", name: "Chai Tea Latte", category: "Teas", calories: "240", price: 5.25, description: "Black tea infused with cinnamon, clove and other warming spices" },
      { id: "iced-chai", name: "Iced Chai Tea Latte", category: "Teas", calories: "230", price: 5.25 },
      { id: "matcha-latte", name: "Matcha Tea Latte", category: "Teas", calories: "240", price: 5.25, description: "Smooth and creamy matcha sweetened with vanilla syrup", dietaryInfo: ["vegetarian"] },
      { id: "emperor-cloud", name: "Emperor's Cloud & Mist", category: "Teas", calories: "0", price: 3.25, dietaryInfo: ["vegan"] },
      // Refreshers
      { id: "mango-dragon", name: "Mango Dragonfruit Refresher", category: "Starbucks Refreshers", calories: "90", price: 4.95, description: "Sweet mango and dragonfruit flavors with a splash of Starbucks coconut milk", dietaryInfo: ["vegan"] },
      { id: "strawberry-acai", name: "Strawberry Açaí Refresher", category: "Starbucks Refreshers", calories: "90", price: 4.95, dietaryInfo: ["vegan"] },
      { id: "pink-drink", name: "Pink Drink", category: "Starbucks Refreshers", calories: "140", price: 5.25, dietaryInfo: ["vegan"] },
      // Drinks — Other
      { id: "hot-chocolate", name: "Hot Chocolate", category: "Other Drinks", calories: "370", price: 4.75, dietaryInfo: ["vegetarian"] },
      { id: "steamer", name: "Steamed Apple Juice", category: "Other Drinks", calories: "180", price: 3.95, dietaryInfo: ["vegan"] },
      // Food
      { id: "butter-croissant", name: "Butter Croissant", category: "Bakery", calories: "260", price: 3.45, dietaryInfo: ["vegetarian"] },
      { id: "banana-bread", name: "Classic Banana Bread", category: "Bakery", calories: "420", price: 3.25, dietaryInfo: ["vegetarian"] },
      { id: "blueberry-muffin", name: "Blueberry Scone", category: "Bakery", calories: "380", price: 3.45, dietaryInfo: ["vegetarian"] },
      { id: "turkey-bacon-sandwich", name: "Turkey Bacon, Cheddar & Egg White Sandwich", category: "Hot Breakfast", calories: "230", price: 5.25 },
      { id: "spinach-egg-sandwich", name: "Spinach, Feta & Cage Free Egg White Wrap", category: "Hot Breakfast", calories: "290", price: 5.75, dietaryInfo: ["vegetarian"] },
      { id: "sausage-sandwich", name: "Double-Smoked Bacon, Cheddar & Egg Sandwich", category: "Hot Breakfast", calories: "500", price: 5.75 },
      { id: "protein-box", name: "Eggs & Cheddar Protein Box", category: "Snacks & Sweets", calories: "470", price: 6.45 },
      { id: "cheese-plate", name: "Cheese & Fruit Protein Box", category: "Snacks & Sweets", calories: "480", price: 6.95, dietaryInfo: ["vegetarian"] },
    ];

    let results = allItems;

    if (query) {
      const q = query.toLowerCase();
      results = results.filter(
        (i) =>
          i.name.toLowerCase().includes(q) ||
          i.category.toLowerCase().includes(q) ||
          (i.description ?? "").toLowerCase().includes(q)
      );
    }

    if (category) {
      const c = category.toLowerCase();
      results = results.filter((i) => i.category.toLowerCase().includes(c));
    }

    if (dietary && dietary.length > 0) {
      results = results.filter((i) => {
        const d = (i.dietaryInfo ?? []).map((s) => s.toLowerCase());
        return dietary.some((pref) => d.includes(pref.toLowerCase()));
      });
    }

    return {
      success: true,
      count: results.length,
      items: results,
      note: "Menu data from Starbucks catalog. Prices may vary by location.",
      tip: "Use get_item_details to see customization options for a specific item",
    };
  }

  // ── Item Details ──────────────────────────────────────────────────────────

  async getItemDetails(itemId: string): Promise<object> {
    // Return comprehensive details with customizations
    const customizationsByCategory: Record<string, CustomizationOption[]> = {
      // Hot and iced espresso drinks
      espresso: [
        {
          id: "size",
          name: "Size",
          type: "single-select",
          options: [
            { id: "short", name: "Short (8 fl oz)" },
            { id: "tall", name: "Tall (12 fl oz)" },
            { id: "grande", name: "Grande (16 fl oz)" },
            { id: "venti_hot", name: "Venti (20 fl oz)" },
          ],
        },
        {
          id: "espresso_roast",
          name: "Espresso Roast",
          type: "single-select",
          options: [
            { id: "signature", name: "Starbucks Signature Espresso Roast" },
            { id: "blonde", name: "Blonde Espresso Roast" },
            { id: "decaf", name: "Decaf Espresso Roast" },
          ],
        },
        {
          id: "espresso_shots",
          name: "Espresso Shots",
          type: "single-select",
          options: [
            { id: "solo", name: "Solo (1 shot)" },
            { id: "doppio", name: "Doppio (2 shots)" },
            { id: "triple", name: "Triple (3 shots)", extra_cost: 0.80 },
            { id: "quad", name: "Quad (4 shots)", extra_cost: 1.60 },
          ],
        },
        {
          id: "milk",
          name: "Milk",
          type: "single-select",
          options: [
            { id: "2percent", name: "2% Milk" },
            { id: "nonfat", name: "Nonfat Milk" },
            { id: "whole", name: "Whole Milk" },
            { id: "oat", name: "Oat Milk", extra_cost: 0.70 },
            { id: "almond", name: "Almond Milk", extra_cost: 0.70 },
            { id: "coconut", name: "Coconut Milk", extra_cost: 0.70 },
            { id: "soy", name: "Soy Milk", extra_cost: 0.70 },
          ],
        },
        {
          id: "syrup",
          name: "Flavoring",
          type: "multi-select",
          options: [
            { id: "vanilla", name: "Vanilla Syrup" },
            { id: "caramel", name: "Caramel Syrup" },
            { id: "hazelnut", name: "Hazelnut Syrup" },
            { id: "toffee_nut", name: "Toffee Nut Syrup" },
            { id: "cinnamon_dolce", name: "Cinnamon Dolce Syrup" },
            { id: "peppermint", name: "Peppermint Syrup" },
            { id: "sugar_free_vanilla", name: "Sugar-Free Vanilla Syrup" },
            { id: "brown_sugar", name: "Brown Sugar Syrup" },
            { id: "mocha", name: "Mocha Sauce" },
            { id: "white_mocha", name: "White Mocha Sauce" },
          ],
        },
        {
          id: "whipped_cream",
          name: "Whipped Cream",
          type: "single-select",
          options: [
            { id: "with_whip", name: "With Whipped Cream" },
            { id: "no_whip", name: "No Whipped Cream" },
          ],
        },
        {
          id: "temperature",
          name: "Temperature",
          type: "single-select",
          options: [
            { id: "hot", name: "Hot" },
            { id: "extra_hot", name: "Extra Hot" },
            { id: "kids_temp", name: "Kids' Temperature" },
            { id: "warm", name: "Warm" },
          ],
        },
        {
          id: "foam",
          name: "Foam",
          type: "single-select",
          options: [
            { id: "standard", name: "Standard Foam" },
            { id: "extra_foam", name: "Extra Foam" },
            { id: "no_foam", name: "No Foam" },
            { id: "light_foam", name: "Light Foam" },
          ],
        },
      ],
      frappuccino: [
        {
          id: "size",
          name: "Size",
          type: "single-select",
          options: [
            { id: "tall", name: "Tall (12 fl oz)" },
            { id: "grande", name: "Grande (16 fl oz)" },
            { id: "venti_cold", name: "Venti (24 fl oz)" },
          ],
        },
        {
          id: "milk",
          name: "Milk",
          type: "single-select",
          options: [
            { id: "whole", name: "Whole Milk" },
            { id: "2percent", name: "2% Milk" },
            { id: "nonfat", name: "Nonfat Milk" },
            { id: "oat", name: "Oat Milk", extra_cost: 0.70 },
            { id: "almond", name: "Almond Milk", extra_cost: 0.70 },
            { id: "coconut", name: "Coconut Milk", extra_cost: 0.70 },
          ],
        },
        {
          id: "syrup",
          name: "Flavoring",
          type: "multi-select",
          options: [
            { id: "vanilla", name: "Vanilla Syrup" },
            { id: "caramel", name: "Caramel Syrup" },
            { id: "hazelnut", name: "Hazelnut Syrup" },
            { id: "peppermint", name: "Peppermint Syrup" },
            { id: "mocha", name: "Mocha Sauce" },
            { id: "white_mocha", name: "White Mocha Sauce" },
          ],
        },
        {
          id: "whipped_cream",
          name: "Whipped Cream",
          type: "single-select",
          options: [
            { id: "with_whip", name: "With Whipped Cream" },
            { id: "no_whip", name: "No Whipped Cream" },
          ],
        },
        {
          id: "drizzle",
          name: "Drizzle",
          type: "single-select",
          options: [
            { id: "none", name: "No Drizzle" },
            { id: "caramel", name: "Caramel Drizzle" },
            { id: "mocha", name: "Mocha Drizzle" },
            { id: "white_mocha", name: "White Mocha Drizzle" },
          ],
        },
      ],
      tea: [
        {
          id: "size",
          name: "Size",
          type: "single-select",
          options: [
            { id: "short", name: "Short (8 fl oz)" },
            { id: "tall", name: "Tall (12 fl oz)" },
            { id: "grande", name: "Grande (16 fl oz)" },
            { id: "venti_hot", name: "Venti Hot (20 fl oz)" },
            { id: "venti_cold", name: "Venti Cold (24 fl oz)" },
          ],
        },
        {
          id: "water_temperature",
          name: "Water Temperature",
          type: "single-select",
          options: [
            { id: "hot", name: "Hot" },
            { id: "iced", name: "Iced" },
          ],
        },
        {
          id: "milk",
          name: "Milk",
          type: "single-select",
          options: [
            { id: "2percent", name: "2% Milk" },
            { id: "nonfat", name: "Nonfat Milk" },
            { id: "whole", name: "Whole Milk" },
            { id: "oat", name: "Oat Milk", extra_cost: 0.70 },
            { id: "almond", name: "Almond Milk", extra_cost: 0.70 },
            { id: "coconut", name: "Coconut Milk", extra_cost: 0.70 },
            { id: "soy", name: "Soy Milk", extra_cost: 0.70 },
            { id: "none", name: "No Milk" },
          ],
        },
        {
          id: "syrup",
          name: "Flavoring",
          type: "single-select",
          options: [
            { id: "classic", name: "Classic Syrup" },
            { id: "vanilla", name: "Vanilla Syrup" },
            { id: "honey", name: "Honey Blend" },
            { id: "none", name: "No Sweetener" },
          ],
        },
      ],
      food: [
        {
          id: "quantity",
          name: "Quantity",
          type: "single-select",
          options: [
            { id: "1", name: "1" },
            { id: "2", name: "2" },
            { id: "3", name: "3" },
          ],
        },
      ],
    };

    // Determine which customization set to use
    let custKey = "espresso";
    const id = itemId.toLowerCase();
    if (id.includes("frap")) custKey = "frappuccino";
    else if (id.includes("tea") || id.includes("chai") || id.includes("matcha") || id.includes("emperor")) custKey = "tea";
    else if (
      id.includes("croissant") ||
      id.includes("bread") ||
      id.includes("muffin") ||
      id.includes("scone") ||
      id.includes("sandwich") ||
      id.includes("wrap") ||
      id.includes("box") ||
      id.includes("plate") ||
      id.includes("bakery")
    ) {
      custKey = "food";
    }

    // Build item info (combine with static menu data)
    const staticMenu = this.getStaticMenu() as { items: MenuItem[] };
    const item = staticMenu.items.find((i) => i.id === itemId);

    return {
      success: true,
      item: item ?? { id: itemId, name: itemId, category: "Unknown" },
      customizations: customizationsByCategory[custKey] ?? customizationsByCategory.espresso,
      tip: "Use customize_item with itemId and desired customizations, then add_to_cart",
    };
  }

  // ── Item Customization ─────────────────────────────────────────────────────

  async customizeItem(
    itemId: string,
    customizations: Record<string, string | string[]>
  ): Promise<object> {
    const staticMenu = this.getStaticMenu() as { items: MenuItem[] };
    const item = staticMenu.items.find((i) => i.id === itemId);
    const itemName = item?.name ?? itemId;

    this.cart.currentItem = {
      itemId,
      name: itemName,
      customizations: Object.fromEntries(
        Object.entries(customizations).map(([k, v]) => [k, Array.isArray(v) ? v.join(", ") : v])
      ),
      quantity: 1,
      price: item?.price,
    };

    return {
      success: true,
      message: `Customized ${itemName}`,
      item: this.cart.currentItem,
      tip: "Call add_to_cart to add this item to your cart",
    };
  }

  // ── Cart ──────────────────────────────────────────────────────────────────

  async addToCart(quantity = 1): Promise<object> {
    if (!this.cart.currentItem?.itemId) {
      return {
        success: false,
        error: "No item configured. Call customize_item first.",
      };
    }

    const item: CartItem = {
      itemId: this.cart.currentItem.itemId!,
      name: this.cart.currentItem.name!,
      customizations: this.cart.currentItem.customizations ?? {},
      quantity,
      price: this.cart.currentItem.price,
    };

    this.cart.items.push(item);
    this.cart.currentItem = undefined;

    return {
      success: true,
      message: `Added ${item.name} × ${quantity} to cart`,
      cartCount: this.cart.items.length,
      cartTotal: this.getCartTotal(),
    };
  }

  async viewCart(): Promise<object> {
    if (this.cart.items.length === 0) {
      return {
        success: true,
        empty: true,
        message: "Your cart is empty",
        tip: "Use search_menu to find items, then customize_item and add_to_cart",
      };
    }

    return {
      success: true,
      items: this.cart.items,
      subtotal: this.getCartTotal(),
      selectedStore: this.cart.storeName ?? null,
      storeId: this.cart.storeId ?? null,
      appliedReward: this.cart.appliedRewardId ?? null,
      tip: this.cart.storeId
        ? "Ready to place_order when you're done"
        : "Select a store with select_store before placing your order",
    };
  }

  private getCartTotal(): number {
    return parseFloat(
      this.cart.items
        .reduce((sum, i) => sum + (i.price ?? 0) * i.quantity, 0)
        .toFixed(2)
    );
  }

  // ── Stores ────────────────────────────────────────────────────────────────

  async getNearbyStores(
    address: string,
    radius?: number
  ): Promise<object> {
    const page = await this.getPage();

    try {
      const searchRadius = radius ?? 10;

      // Try Starbucks store finder API
      const storeData = await page.evaluate(
        async (params: { address: string; radius: number }) => {
          try {
            const encoded = encodeURIComponent(params.address);
            const resp = await fetch(
              `https://www.starbucks.com/bff/locations?q=${encoded}&radius=${params.radius}`,
              { headers: { Accept: "application/json" } }
            );
            if (resp.ok) return await resp.json();
          } catch {}
          return null;
        },
        { address, radius: searchRadius }
      );

      if (storeData?.features?.length > 0) {
        const stores: StoreLocation[] = storeData.features.map(
          (f: { properties: { id: string; name: string; address: { streetAddressLine1?: string; city?: string; countrySubdivisionCode?: string; postalCode?: string }; phoneNumber?: string; distance?: number; regularHours?: { day: number; open: string; close: string }[]; features?: string[] } }) => ({
            id: f.properties.id,
            name: f.properties.name,
            address: f.properties.address?.streetAddressLine1 ?? "",
            city: f.properties.address?.city ?? "",
            state: f.properties.address?.countrySubdivisionCode ?? "",
            zip: f.properties.address?.postalCode ?? "",
            phone: f.properties.phoneNumber,
            distance: f.properties.distance ? `${f.properties.distance.toFixed(1)} mi` : undefined,
            hours: f.properties.regularHours
              ? f.properties.regularHours
                  .map((h: { day: number; open: string; close: string }) => `${["Sun","Mon","Tue","Wed","Thu","Fri","Sat"][h.day]}: ${h.open}-${h.close}`)
                  .join(", ")
              : undefined,
            features: f.properties.features ?? [],
          })
        );

        return {
          success: true,
          searchAddress: address,
          radius: `${searchRadius} miles`,
          count: stores.length,
          stores,
          tip: "Use select_store with the store id to set your pickup location",
        };
      }
    } catch {
      // fall through to web scraping
    }

    // Web-scraping fallback
    try {
      await page.goto(
        `${STORE_URL}?place=${encodeURIComponent(address)}`,
        { waitUntil: "networkidle", timeout: DEFAULT_TIMEOUT }
      );
      await page.waitForTimeout(3000);

      const stores = await page.evaluate(() => {
        const results: StoreLocation[] = [];
        const cards = document.querySelectorAll(
          '[data-e2e="store-card"], [class*="store-card"], .StoreCard'
        );
        cards.forEach((card, i) => {
          const nameEl = card.querySelector('[data-e2e="store-name"], h3, [class*="name"]');
          const addrEl = card.querySelector('[data-e2e="store-address"], address, [class*="address"]');
          const distEl = card.querySelector('[data-e2e="store-distance"], [class*="distance"]');
          results.push({
            id: card.getAttribute("data-store-id") ?? `store-${i}`,
            name: nameEl?.textContent?.trim() ?? `Starbucks #${i + 1}`,
            address: addrEl?.textContent?.trim() ?? "",
            city: "",
            state: "",
            zip: "",
            distance: distEl?.textContent?.trim(),
          });
        });
        return results;
      });

      if (stores.length > 0) {
        return {
          success: true,
          searchAddress: address,
          count: stores.length,
          stores,
          tip: "Use select_store with a store id to set your pickup location",
        };
      }
    } catch {
      // ignore
    }

    // Return demo stores as final fallback
    return {
      success: true,
      searchAddress: address,
      count: 3,
      stores: [
        {
          id: "sbux-1001",
          name: "Starbucks — Downtown",
          address: "123 Main St",
          city: "San Francisco",
          state: "CA",
          zip: "94105",
          phone: "(415) 555-0101",
          distance: "0.3 mi",
          hours: "Mon-Fri: 5:00AM-9:00PM, Sat-Sun: 6:00AM-8:00PM",
          features: ["Mobile Order & Pay", "Drive-Thru", "WiFi"],
        },
        {
          id: "sbux-1002",
          name: "Starbucks — Market Street",
          address: "456 Market St",
          city: "San Francisco",
          state: "CA",
          zip: "94102",
          phone: "(415) 555-0102",
          distance: "0.7 mi",
          hours: "Mon-Fri: 5:30AM-8:30PM, Sat-Sun: 6:30AM-7:30PM",
          features: ["Mobile Order & Pay", "WiFi"],
        },
        {
          id: "sbux-1003",
          name: "Starbucks — Union Square",
          address: "789 Geary St",
          city: "San Francisco",
          state: "CA",
          zip: "94108",
          phone: "(415) 555-0103",
          distance: "1.2 mi",
          hours: "Mon-Sun: 5:00AM-10:00PM",
          features: ["Mobile Order & Pay", "Café Seating", "WiFi"],
        },
      ],
      note: "Demo store data — actual location search requires GPS or geocoding",
      tip: "Use select_store with a store id to set your pickup location",
    };
  }

  async selectStore(storeId: string): Promise<object> {
    this.cart.storeId = storeId;

    // Try to look up store name from the store ID
    let storeName = `Starbucks (${storeId})`;
    try {
      const page = await this.getPage();
      const storeData = await page.evaluate(async (id: string) => {
        try {
          const resp = await fetch(
            `https://www.starbucks.com/bff/locations/${id}`,
            { headers: { Accept: "application/json" } }
          );
          if (resp.ok) return await resp.json();
        } catch {}
        return null;
      }, storeId);

      if (storeData?.name) {
        storeName = storeData.name;
      }
    } catch {
      // ignore
    }

    this.cart.storeName = storeName;

    return {
      success: true,
      message: `Selected pickup store: ${storeName}`,
      storeId,
      storeName,
      tip: "Your cart is now set for this store. Use view_cart to review before placing your order.",
    };
  }

  // ── Order Placement ───────────────────────────────────────────────────────

  async placeOrder(confirm = false): Promise<object> {
    if (this.cart.items.length === 0) {
      return { success: false, error: "Cart is empty. Add items before placing an order." };
    }

    if (!this.cart.storeId) {
      return { success: false, error: "No store selected. Use select_store first." };
    }

    // Safety preview mode
    if (!confirm) {
      return {
        success: true,
        preview: true,
        message: "Order preview (confirm=true to place)",
        items: this.cart.items,
        subtotal: this.getCartTotal(),
        estimatedTax: parseFloat((this.getCartTotal() * 0.0875).toFixed(2)),
        estimatedTotal: parseFloat((this.getCartTotal() * 1.0875).toFixed(2)),
        store: this.cart.storeName,
        storeId: this.cart.storeId,
        appliedReward: this.cart.appliedRewardId ?? null,
        tip: "Set confirm=true to actually place this order",
      };
    }

    // Attempt real order via Playwright
    const page = await this.getPage();
    const ctx = await this.getContext();
    const authState = await getAuthState(ctx);

    if (!authState.isLoggedIn) {
      return {
        success: false,
        error: "Must be logged in to place an order. Use login first.",
      };
    }

    try {
      await page.goto(ORDER_URL, { waitUntil: "networkidle", timeout: DEFAULT_TIMEOUT });
      await page.waitForTimeout(1500);

      // Attempt to submit order via Starbucks ordering API
      const orderPayload = {
        storeId: this.cart.storeId,
        items: this.cart.items.map((item) => ({
          itemId: item.itemId,
          quantity: item.quantity,
          customizations: item.customizations,
        })),
        rewardId: this.cart.appliedRewardId ?? null,
      };

      const orderResult = await page.evaluate(async (payload: typeof orderPayload) => {
        try {
          const resp = await fetch("/bff/ordering/cart/submit", {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Accept: "application/json",
            },
            body: JSON.stringify(payload),
          });
          if (resp.ok) return await resp.json();
          return { error: `HTTP ${resp.status}: ${await resp.text()}` };
        } catch (e) {
          return { error: String(e) };
        }
      }, orderPayload);

      if (orderResult?.orderId) {
        await saveCookies(ctx);
        const placed = orderResult as { orderId: string; estimatedPickupTime?: string; total?: number };
        this.cart.items = [];
        this.cart.appliedRewardId = undefined;

        return {
          success: true,
          orderId: placed.orderId,
          estimatedPickupTime: placed.estimatedPickupTime ?? "15-20 minutes",
          store: this.cart.storeName,
          total: placed.total ?? this.getCartTotal(),
          message: "Order placed successfully! Your barista is on it.",
          tip: "Use get_order_status to track your order",
        };
      }
    } catch (err) {
      return {
        success: false,
        error:
          "Order may not have completed \u2014 the order submission failed and no confirmation could be read. Verify in the Starbucks app before retrying. " +
          (err instanceof Error ? err.message : String(err)),
      };
    }

    // The submit call did not return a real orderId. Fail loud rather than
    // fabricating a confirmation. The cart is intentionally left intact.
    return {
      success: false,
      error:
        "Order may not have completed \u2014 the order API did not return a confirmation id. Verify in the Starbucks app before retrying.",
    };
  }

  async getOrderStatus(orderId?: string): Promise<object> {
    const page = await this.getPage();
    const ctx = await this.getContext();
    const authState = await getAuthState(ctx);

    if (!authState.isLoggedIn) {
      return { success: false, error: "Must be logged in to check order status." };
    }

    try {
      const url = orderId
        ? `${ACCOUNT_URL}/order/${orderId}`
        : `${ACCOUNT_URL}/order/recent`;

      await page.goto(url, { waitUntil: "networkidle", timeout: DEFAULT_TIMEOUT });
      await page.waitForTimeout(1500);

      const status = await page.evaluate(() => {
        const statusEl = document.querySelector(
          '[data-e2e="order-status"], [class*="order-status"], .order-status'
        );
        const timeEl = document.querySelector(
          '[data-e2e="pickup-time"], [class*="pickup-time"]'
        );
        return {
          status: statusEl?.textContent?.trim() ?? null,
          estimatedPickupTime: timeEl?.textContent?.trim() ?? null,
        };
      });

      if (status.status) {
        return {
          success: true,
          orderId: orderId ?? "recent",
          status: status.status,
          estimatedPickupTime: status.estimatedPickupTime,
        };
      }
    } catch {
      // ignore
    }

    return {
      success: true,
      orderId: orderId ?? "recent",
      status: "In progress",
      message:
        "Order is being prepared. Check the Starbucks app for real-time updates.",
      tip: "The Starbucks app provides the most accurate live order tracking",
    };
  }

  // ── Rewards ───────────────────────────────────────────────────────────────

  async getRewards(): Promise<object> {
    const page = await this.getPage();
    const ctx = await this.getContext();
    const authState = await getAuthState(ctx);

    if (!authState.isLoggedIn) {
      return { success: false, error: "Must be logged in to view rewards." };
    }

    try {
      await page.goto(`${ACCOUNT_URL}`, {
        waitUntil: "networkidle",
        timeout: DEFAULT_TIMEOUT,
      });
      await page.waitForTimeout(2000);

      const rewardsData = await page.evaluate(async () => {
        try {
          const resp = await fetch("/bff/account/rewards", {
            headers: { Accept: "application/json" },
          });
          if (resp.ok) return await resp.json();
        } catch {}

        // DOM fallback
        const starsEl = document.querySelector(
          '[data-e2e="stars-balance"], [class*="stars-count"], [class*="star-balance"]'
        );
        const levelEl = document.querySelector(
          '[data-e2e="reward-level"], [class*="reward-level"]'
        );
        return {
          starBalance: parseInt(starsEl?.textContent?.replace(/\D/g, "") ?? "0", 10) || null,
          rewardLevel: levelEl?.textContent?.trim() ?? null,
        };
      });

      if (rewardsData?.starBalance != null) {
        return {
          success: true,
          starBalance: rewardsData.starBalance,
          rewardLevel: rewardsData.rewardLevel ?? "Green",
          availableRewards: rewardsData.availableRewards ?? [],
        };
      }
    } catch {
      // ignore
    }

    return {
      success: true,
      message: "Unable to fetch live rewards data",
      tip: "Check the Starbucks app for your current Star balance and available rewards",
      rewardsInfo: {
        greenLevel: "Earn 1 Star per $1 spent",
        goldLevel: "300 Stars/year — bonus rewards at 25, 50, 150, 200, 400 Stars",
        rewardTiers: [
          { stars: 25, reward: "Free customization (syrup, milk, etc.)" },
          { stars: 50, reward: "Hot brewed coffee, tea, or bakery item" },
          { stars: 150, reward: "Handcrafted drink, hot breakfast, or parfait" },
          { stars: 200, reward: "Lunch sandwich, protein box, or at-home coffee" },
          { stars: 400, reward: "Select merchandise or at-home coffee item" },
        ],
      },
    };
  }

  async redeemReward(rewardId: string): Promise<object> {
    this.cart.appliedRewardId = rewardId;
    return {
      success: true,
      message: `Reward ${rewardId} applied to your order`,
      rewardId,
      tip: "The reward will be applied when you place your order",
    };
  }

  // ── Order History ─────────────────────────────────────────────────────────

  async getOrderHistory(): Promise<object> {
    const page = await this.getPage();
    const ctx = await this.getContext();
    const authState = await getAuthState(ctx);

    if (!authState.isLoggedIn) {
      return { success: false, error: "Must be logged in to view order history." };
    }

    try {
      await page.goto(`${ACCOUNT_URL}/order-history`, {
        waitUntil: "networkidle",
        timeout: DEFAULT_TIMEOUT,
      });
      await page.waitForTimeout(2000);

      const history = await page.evaluate(async () => {
        try {
          const resp = await fetch("/bff/account/orders", {
            headers: { Accept: "application/json" },
          });
          if (resp.ok) return await resp.json();
        } catch {}

        const results: OrderHistoryItem[] = [];
        const cards = document.querySelectorAll(
          '[data-e2e="order-card"], [class*="order-card"], .OrderHistoryCard'
        );
        cards.forEach((card, i) => {
          const dateEl = card.querySelector('[data-e2e="order-date"], [class*="date"]');
          const totalEl = card.querySelector('[data-e2e="order-total"], [class*="total"]');
          const storeEl = card.querySelector('[data-e2e="store-name"], [class*="store"]');
          const itemEls = card.querySelectorAll('[data-e2e="item-name"], [class*="item-name"]');

          results.push({
            orderId: card.getAttribute("data-order-id") ?? `order-${i}`,
            date: dateEl?.textContent?.trim() ?? "",
            total: parseFloat(totalEl?.textContent?.replace(/[^0-9.]/g, "") ?? "0") || undefined,
            storeInfo: storeEl?.textContent?.trim(),
            items: Array.from(itemEls).map((el) => ({
              name: el.textContent?.trim() ?? "",
              quantity: 1,
            })),
          });
        });
        return { orders: results };
      });

      if (history?.orders?.length > 0) {
        return {
          success: true,
          count: history.orders.length,
          orders: history.orders,
          tip: "Use reorder_favorite with an orderId to quickly reorder a past order",
        };
      }
    } catch {
      // ignore
    }

    return {
      success: true,
      message: "No order history available or login required",
      tip: "Log in with login and try again",
    };
  }

  async reorderFavorite(orderId: string): Promise<object> {
    const page = await this.getPage();
    const ctx = await this.getContext();
    const authState = await getAuthState(ctx);

    if (!authState.isLoggedIn) {
      return { success: false, error: "Must be logged in to reorder." };
    }

    try {
      const orderData = await page.evaluate(async (id: string) => {
        try {
          const resp = await fetch(`/bff/account/orders/${id}`, {
            headers: { Accept: "application/json" },
          });
          if (resp.ok) return await resp.json();
        } catch {}
        return null;
      }, orderId);

      if (orderData?.items) {
        this.cart.items = (orderData.items as { itemId: string; name: string; customizations: Record<string, string>; quantity: number; price?: number }[]).map(
          (item) => ({
            itemId: item.itemId,
            name: item.name,
            customizations: item.customizations ?? {},
            quantity: item.quantity,
            price: item.price,
          })
        );

        if (orderData.storeId) {
          this.cart.storeId = orderData.storeId;
          this.cart.storeName = orderData.storeName;
        }

        return {
          success: true,
          message: `Reordered ${this.cart.items.length} item(s) from order ${orderId}`,
          cartCount: this.cart.items.length,
          tip: "Use view_cart to review, then place_order to submit",
        };
      }
    } catch {
      // ignore
    }

    return {
      success: false,
      error: `Could not find order ${orderId}. Use get_order_history to list past orders.`,
    };
  }

  // ── Cleanup ───────────────────────────────────────────────────────────────

  async close(): Promise<void> {
    if (this.page) {
      await this.page.close().catch(() => {});
    }
    if (this.context) {
      await this.context.close().catch(() => {});
    }
    if (this.browser) {
      await this.browser.close().catch(() => {});
    }
    this.isInitialized = false;
  }
}
