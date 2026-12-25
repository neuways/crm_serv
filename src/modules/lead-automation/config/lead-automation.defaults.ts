import {
  AutomationCategoryConfig,
  AutomationLocationConfig,
  LeadAutomationSearchEngineKey,
  LeadAutomationSearchEngineLabel,
} from "../types/lead-automation.types.js";

export const DEFAULT_AUTOMATION_CONFIG_KEY = "default_serpapi_phase1" as const;
export const DEFAULT_PROVIDER_ID = "serpapi" as const;
export const DEFAULT_TARGET_COUNTRY = "India" as const;
export const DEFAULT_LANGUAGE = "English" as const;
export const DEFAULT_LANGUAGE_CODE = "en" as const;
export const DEFAULT_COUNTRY_CODE = "in" as const;
export const DEFAULT_TIMEZONE = "Asia/Kolkata" as const;
export const DEFAULT_INTERVAL_HOURS = 1;
export const DEFAULT_MAX_SEARCHES_PER_RUN = 1;
export const DEFAULT_IMPORT_MIN_PER_CATEGORY = 1;
export const DEFAULT_IMPORT_MAX_PER_CATEGORY = 3;
export const DEFAULT_DAILY_LIMIT = 6;
export const DEFAULT_HOURLY_LIMIT = 50;
export const DEFAULT_MONTHLY_PLAN_LIMIT = 250;
export const DEFAULT_MONTHLY_LIMIT = 220;
export const DEFAULT_RESERVED_CREDITS = 30;
export const DEFAULT_RESULT_LIMIT = 20;
export const DEFAULT_MIXED_PREFERRED_PER_CATEGORY = 2;
export const DEFAULT_MIXED_MAX_PER_CATEGORY = 3;
export const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;
export const DEFAULT_LOCK_LEASE_MS = 10 * 60_000; // 10 minutes
export const DEFAULT_STALE_RUN_TIMEOUT_MS = 15 * 60_000; // 15 minutes
export const HEARTBEAT_INTERVAL_MS = 30_000; // 30 seconds independent worker heartbeat
export const HEARTBEAT_STALE_THRESHOLD_MS = 120_000; // 120 seconds (4x heartbeat interval)

export const SEARCH_ENGINE_LABELS: Record<
  LeadAutomationSearchEngineKey,
  LeadAutomationSearchEngineLabel
> = {
  google_maps: "Google Maps",
  google: "Google Search",
};

/**
 * Default 24/7 IST schedule slots (every 4 hours, alternating Google Maps / Google Search).
 * Total default daily searches: 6.
 */
export const DEFAULT_SCHEDULE_SLOTS: Array<{
  hourIst: number;
  label: string;
  searchEngine: LeadAutomationSearchEngineKey;
}> = [
  { hourIst: 0, label: "12:00 AM", searchEngine: "google_maps" },
  { hourIst: 4, label: "04:00 AM", searchEngine: "google" },
  { hourIst: 8, label: "08:00 AM", searchEngine: "google_maps" },
  { hourIst: 12, label: "12:00 PM", searchEngine: "google" },
  { hourIst: 16, label: "04:00 PM", searchEngine: "google_maps" },
  { hourIst: 20, label: "08:00 PM", searchEngine: "google" },
];

export const DEFAULT_DELHI_NCR_LOCATIONS: AutomationLocationConfig[] = [
  // NOIDA (8)
  { id: "loc_noida_sec18", city: "Noida", locality: "Sector 18", marketRegion: "Noida", state: "Uttar Pradesh", country: "India", enabled: true },
  { id: "loc_noida_sec62", city: "Noida", locality: "Sector 62", marketRegion: "Noida", state: "Uttar Pradesh", country: "India", enabled: true },
  { id: "loc_noida_sec63", city: "Noida", locality: "Sector 63", marketRegion: "Noida", state: "Uttar Pradesh", country: "India", enabled: true },
  { id: "loc_noida_sec65", city: "Noida", locality: "Sector 65", marketRegion: "Noida", state: "Uttar Pradesh", country: "India", enabled: true },
  { id: "loc_noida_sec104", city: "Noida", locality: "Sector 104", marketRegion: "Noida", state: "Uttar Pradesh", country: "India", enabled: true },
  { id: "loc_noida_sec125", city: "Noida", locality: "Sector 125", marketRegion: "Noida", state: "Uttar Pradesh", country: "India", enabled: true },
  { id: "loc_noida_sec135", city: "Noida", locality: "Sector 135", marketRegion: "Noida", state: "Uttar Pradesh", country: "India", enabled: true },
  { id: "loc_noida_expressway", city: "Noida", locality: "Noida Expressway", marketRegion: "Noida", state: "Uttar Pradesh", country: "India", enabled: true },
  // DELHI (17)
  { id: "loc_delhi_chandni_chowk", city: "Delhi", locality: "Chandni Chowk", marketRegion: "Delhi", state: "Delhi", country: "India", enabled: true },
  { id: "loc_delhi_karol_bagh", city: "Delhi", locality: "Karol Bagh", marketRegion: "Delhi", state: "Delhi", country: "India", enabled: true },
  { id: "loc_delhi_lajpat_nagar", city: "Delhi", locality: "Lajpat Nagar", marketRegion: "Delhi", state: "Delhi", country: "India", enabled: true },
  { id: "loc_delhi_gandhi_nagar", city: "Delhi", locality: "Gandhi Nagar", marketRegion: "Delhi", state: "Delhi", country: "India", enabled: true },
  { id: "loc_delhi_sadar_bazaar", city: "Delhi", locality: "Sadar Bazaar", marketRegion: "Delhi", state: "Delhi", country: "India", enabled: true },
  { id: "loc_delhi_nehru_place", city: "Delhi", locality: "Nehru Place", marketRegion: "Delhi", state: "Delhi", country: "India", enabled: true },
  { id: "loc_delhi_kirti_nagar", city: "Delhi", locality: "Kirti Nagar", marketRegion: "Delhi", state: "Delhi", country: "India", enabled: true },
  { id: "loc_delhi_connaught_place", city: "Delhi", locality: "Connaught Place", marketRegion: "Delhi", state: "Delhi", country: "India", enabled: true },
  { id: "loc_delhi_south_extension", city: "Delhi", locality: "South Extension", marketRegion: "Delhi", state: "Delhi", country: "India", enabled: true },
  { id: "loc_delhi_rajouri_garden", city: "Delhi", locality: "Rajouri Garden", marketRegion: "Delhi", state: "Delhi", country: "India", enabled: true },
  { id: "loc_delhi_rohini", city: "Delhi", locality: "Rohini", marketRegion: "Delhi", state: "Delhi", country: "India", enabled: true },
  { id: "loc_delhi_pitampura", city: "Delhi", locality: "Pitampura", marketRegion: "Delhi", state: "Delhi", country: "India", enabled: true },
  { id: "loc_delhi_punjabi_bagh", city: "Delhi", locality: "Punjabi Bagh", marketRegion: "Delhi", state: "Delhi", country: "India", enabled: true },
  { id: "loc_delhi_okhla", city: "Delhi", locality: "Okhla Industrial Area", marketRegion: "Delhi", state: "Delhi", country: "India", enabled: true },
  { id: "loc_delhi_bawana", city: "Delhi", locality: "Bawana Industrial Area", marketRegion: "Delhi", state: "Delhi", country: "India", enabled: true },
  { id: "loc_delhi_naraina", city: "Delhi", locality: "Naraina", marketRegion: "Delhi", state: "Delhi", country: "India", enabled: true },
  { id: "loc_delhi_mayapuri", city: "Delhi", locality: "Mayapuri", marketRegion: "Delhi", state: "Delhi", country: "India", enabled: true },
  // OTHER NCR (11)
  { id: "loc_greater_noida", city: "Greater Noida", marketRegion: "Other NCR", state: "Uttar Pradesh", country: "India", enabled: true },
  { id: "loc_greater_noida_west", city: "Greater Noida West", marketRegion: "Other NCR", state: "Uttar Pradesh", country: "India", enabled: true },
  { id: "loc_noida_extension", city: "Noida Extension", marketRegion: "Other NCR", state: "Uttar Pradesh", country: "India", enabled: true },
  { id: "loc_yamuna_expressway", city: "Yamuna Expressway", marketRegion: "Other NCR", state: "Uttar Pradesh", country: "India", enabled: true },
  { id: "loc_gurugram", city: "Gurugram", marketRegion: "Other NCR", state: "Haryana", country: "India", enabled: true },
  { id: "loc_faridabad", city: "Faridabad", marketRegion: "Other NCR", state: "Haryana", country: "India", enabled: true },
  { id: "loc_ghaziabad", city: "Ghaziabad", marketRegion: "Other NCR", state: "Uttar Pradesh", country: "India", enabled: true },
  { id: "loc_indirapuram", city: "Indirapuram", marketRegion: "Other NCR", state: "Uttar Pradesh", country: "India", enabled: true },
  { id: "loc_vaishali", city: "Vaishali", marketRegion: "Other NCR", state: "Uttar Pradesh", country: "India", enabled: true },
  { id: "loc_sahibabad", city: "Sahibabad", marketRegion: "Other NCR", state: "Uttar Pradesh", country: "India", enabled: true },
  { id: "loc_manesar", city: "Manesar", marketRegion: "Other NCR", state: "Haryana", country: "India", enabled: true },
];

/**
 * Formats a location label cleanly and prevents duplicates like "Indirapuram, Indirapuram".
 */
export function formatAutomationLocationLabel(loc: {
  city: string;
  locality?: string;
}): string {
  const city = (loc.city || "").trim();
  const locality = (loc.locality || "").trim();
  if (!locality || locality.toLowerCase() === city.toLowerCase()) {
    return city;
  }
  return `${locality}, ${city}`;
}

export const DEFAULT_BUSINESS_CATEGORIES: AutomationCategoryConfig[] = [
  // A. Saree, Fashion & Textile
  { id: "cat_premium_saree_showroom", name: "Premium Saree Showroom", keyword: "premium saree showroom", group: "Saree, Fashion & Textile", enabled: true },
  { id: "cat_bridal_saree_showroom", name: "Bridal Saree Showroom", keyword: "bridal saree showroom", group: "Saree, Fashion & Textile", enabled: true },
  { id: "cat_designer_saree_showroom", name: "Designer Saree Showroom", keyword: "designer saree showroom", group: "Saree, Fashion & Textile", enabled: true },
  { id: "cat_saree_wholesaler", name: "Saree Wholesaler", keyword: "saree wholesaler", group: "Saree, Fashion & Textile", enabled: true },
  { id: "cat_bridal_lehenga_showroom", name: "Bridal Lehenga Showroom", keyword: "bridal lehenga showroom", group: "Saree, Fashion & Textile", enabled: true },
  { id: "cat_garment_manufacturer", name: "Garment Manufacturer", keyword: "garment manufacturer", group: "Saree, Fashion & Textile", enabled: true },
  { id: "cat_textile_manufacturer", name: "Textile Manufacturer", keyword: "textile manufacturer", group: "Saree, Fashion & Textile", enabled: true },
  { id: "cat_textile_wholesaler", name: "Textile Wholesaler", keyword: "textile wholesaler", group: "Saree, Fashion & Textile", enabled: true },
  { id: "cat_clothing_brand_showroom", name: "Clothing Brand Showroom", keyword: "clothing brand showroom", group: "Saree, Fashion & Textile", enabled: true },
  { id: "cat_designer_fashion_boutique", name: "Designer Fashion Boutique", keyword: "designer fashion boutique", group: "Saree, Fashion & Textile", enabled: false },
  { id: "cat_garment_exporter", name: "Garment Exporter", keyword: "garment exporter", group: "Saree, Fashion & Textile", enabled: true },
  // B. Jewellery
  { id: "cat_gold_jewellery_showroom", name: "Gold Jewellery Showroom", keyword: "gold jewellery showroom", group: "Jewellery", enabled: true },
  { id: "cat_diamond_jewellery_showroom", name: "Diamond Jewellery Showroom", keyword: "diamond jewellery showroom", group: "Jewellery", enabled: true },
  { id: "cat_jewellery_wholesaler", name: "Jewellery Wholesaler", keyword: "jewellery wholesaler", group: "Jewellery", enabled: true },
  { id: "cat_jewellery_manufacturer", name: "Jewellery Manufacturer", keyword: "jewellery manufacturer", group: "Jewellery", enabled: false },
  { id: "cat_premium_jewellery_store", name: "Premium Jewellery Store", keyword: "premium jewellery store", group: "Jewellery", enabled: true },
  // C. Automobile
  { id: "cat_car_dealership", name: "Car Dealership", keyword: "car dealership", group: "Automobile", enabled: true },
  { id: "cat_luxury_car_showroom", name: "Luxury Car Showroom", keyword: "luxury car showroom", group: "Automobile", enabled: true },
  { id: "cat_automobile_distributor", name: "Automobile Distributor", keyword: "automobile distributor", group: "Automobile", enabled: false },
  { id: "cat_auto_parts_wholesaler", name: "Automobile Parts Wholesaler", keyword: "automobile parts wholesaler", group: "Automobile", enabled: false },
  // D. Furniture & Interiors
  { id: "cat_premium_furniture_showroom", name: "Premium Furniture Showroom", keyword: "premium furniture showroom", group: "Furniture & Interiors", enabled: true },
  { id: "cat_furniture_manufacturer", name: "Furniture Manufacturer", keyword: "furniture manufacturer", group: "Furniture & Interiors", enabled: false },
  { id: "cat_interior_design_company", name: "Interior Design Company", keyword: "interior design company", group: "Furniture & Interiors", enabled: false },
  { id: "cat_modular_kitchen_showroom", name: "Modular Kitchen Showroom", keyword: "modular kitchen showroom", group: "Furniture & Interiors", enabled: false },
  { id: "cat_home_decor_showroom", name: "Home Decor Showroom", keyword: "home decor showroom", group: "Furniture & Interiors", enabled: false },
  // E. Electronics
  { id: "cat_electronics_showroom", name: "Electronics Showroom", keyword: "electronics showroom", group: "Electronics", enabled: true },
  { id: "cat_electronics_distributor", name: "Electronics Distributor", keyword: "electronics distributor", group: "Electronics", enabled: false },
  { id: "cat_electrical_goods_wholesaler", name: "Electrical Goods Wholesaler", keyword: "electrical goods wholesaler", group: "Electronics", enabled: false },
  { id: "cat_home_appliance_distributor", name: "Home Appliance Distributor", keyword: "home appliance distributor", group: "Electronics", enabled: false },
  // F. Hospitality
  { id: "cat_hotel_business", name: "Hotel Business", keyword: "hotel business", group: "Hospitality", enabled: false },
  { id: "cat_banquet_hall", name: "Banquet Hall", keyword: "banquet hall", group: "Hospitality", enabled: false },
  { id: "cat_restaurant_chain", name: "Restaurant Chain", keyword: "restaurant chain", group: "Hospitality", enabled: true },
  { id: "cat_food_franchise", name: "Food Franchise", keyword: "food franchise", group: "Hospitality", enabled: false },
  { id: "cat_catering_company", name: "Catering Company", keyword: "catering company", group: "Hospitality", enabled: false },
  // G. Manufacturing & Industrial
  { id: "cat_manufacturing_company", name: "Manufacturing Company", keyword: "manufacturing company", group: "Manufacturing & Industrial", enabled: true },
  { id: "cat_industrial_manufacturer", name: "Industrial Manufacturer", keyword: "industrial manufacturer", group: "Manufacturing & Industrial", enabled: false },
  { id: "cat_industrial_equipment_supplier", name: "Industrial Equipment Supplier", keyword: "industrial equipment supplier", group: "Manufacturing & Industrial", enabled: true },
  { id: "cat_packaging_manufacturer", name: "Packaging Manufacturer", keyword: "packaging manufacturer", group: "Manufacturing & Industrial", enabled: false },
  { id: "cat_pharmaceutical_manufacturer", name: "Pharmaceutical Manufacturer", keyword: "pharmaceutical manufacturer", group: "Manufacturing & Industrial", enabled: false },
  { id: "cat_export_house", name: "Export House", keyword: "export house", group: "Manufacturing & Industrial", enabled: true },
  // H. Wholesale & Distribution
  { id: "cat_fmcg_distributor", name: "FMCG Distributor", keyword: "FMCG distributor", group: "Wholesale & Distribution", enabled: true },
  { id: "cat_wholesale_trader", name: "Wholesale Trader", keyword: "wholesale trader", group: "Wholesale & Distribution", enabled: true },
  { id: "cat_hardware_wholesaler", name: "Hardware Wholesaler", keyword: "hardware wholesaler", group: "Wholesale & Distribution", enabled: false },
  { id: "cat_building_material_supplier", name: "Building Material Supplier", keyword: "building material supplier", group: "Wholesale & Distribution", enabled: false },
  { id: "cat_marble_granite_showroom", name: "Marble & Granite Showroom", keyword: "marble and granite showroom", group: "Wholesale & Distribution", enabled: true },
  { id: "cat_import_export_company", name: "Import Export Company", keyword: "import export company", group: "Wholesale & Distribution", enabled: false },
  // I. Healthcare
  { id: "cat_private_hospital", name: "Private Hospital", keyword: "private hospital", group: "Healthcare", enabled: true },
  { id: "cat_diagnostic_centre", name: "Diagnostic Centre", keyword: "diagnostic centre", group: "Healthcare", enabled: false },
  { id: "cat_healthcare_chain", name: "Healthcare Chain", keyword: "healthcare chain", group: "Healthcare", enabled: false },
  { id: "cat_multi_speciality_clinic", name: "Multi-Speciality Clinic", keyword: "multi speciality clinic", group: "Healthcare", enabled: false },
  // J. Education
  { id: "cat_private_school", name: "Private School", keyword: "private school", group: "Education", enabled: true },
  { id: "cat_coaching_institute", name: "Coaching Institute", keyword: "coaching institute", group: "Education", enabled: false },
  { id: "cat_education_group", name: "Education Group", keyword: "education group", group: "Education", enabled: false },
  { id: "cat_training_institute", name: "Training Institute", keyword: "training institute", group: "Education", enabled: false },
  // K. Corporate Businesses
  { id: "cat_it_company", name: "IT Company", keyword: "IT company", group: "Corporate Businesses", enabled: true },
  { id: "cat_software_company", name: "Software Company", keyword: "software company", group: "Corporate Businesses", enabled: false },
  { id: "cat_corporate_office", name: "Corporate Office", keyword: "corporate office", group: "Corporate Businesses", enabled: true },
  { id: "cat_logistics_company", name: "Logistics Company", keyword: "logistics company", group: "Corporate Businesses", enabled: false },
  { id: "cat_warehousing_company", name: "Warehousing Company", keyword: "warehousing company", group: "Corporate Businesses", enabled: false },
  { id: "cat_business_consultancy", name: "Established Business Consultancy", keyword: "established business consultancy", group: "Corporate Businesses", enabled: false },
];

/**
 * Curated high-relevance category-to-market pairings used for fair balanced rotation.
 */
export const DEFAULT_CATEGORY_MARKET_PAIRS: Array<{
  keyword: string;
  location: string;
  city: string;
  locality?: string;
}> = [
  { keyword: "premium saree showroom", location: "Chandni Chowk, Delhi", city: "Delhi", locality: "Chandni Chowk" },
  { keyword: "gold jewellery showroom", location: "Karol Bagh, Delhi", city: "Delhi", locality: "Karol Bagh" },
  { keyword: "garment wholesaler", location: "Gandhi Nagar, Delhi", city: "Delhi", locality: "Gandhi Nagar" },
  { keyword: "premium furniture showroom", location: "Kirti Nagar, Delhi", city: "Delhi", locality: "Kirti Nagar" },
  { keyword: "manufacturing company", location: "Greater Noida", city: "Greater Noida" },
  { keyword: "industrial equipment supplier", location: "Faridabad", city: "Faridabad" },
  { keyword: "corporate office", location: "Gurugram", city: "Gurugram" },
  { keyword: "bridal lehenga showroom", location: "Lajpat Nagar, Delhi", city: "Delhi", locality: "Lajpat Nagar" },
  { keyword: "electronics showroom", location: "Nehru Place, Delhi", city: "Delhi", locality: "Nehru Place" },
  { keyword: "IT company", location: "Sector 62, Noida", city: "Noida", locality: "Sector 62" },
  { keyword: "luxury car showroom", location: "Connaught Place, Delhi", city: "Delhi", locality: "Connaught Place" },
  { keyword: "export house", location: "Okhla Industrial Area, Delhi", city: "Delhi", locality: "Okhla Industrial Area" },
  { keyword: "wholesale trader", location: "Sadar Bazaar, Delhi", city: "Delhi", locality: "Sadar Bazaar" },
  { keyword: "marble and granite showroom", location: "Sector 18, Noida", city: "Noida", locality: "Sector 18" },
  { keyword: "diamond jewellery showroom", location: "South Extension, Delhi", city: "Delhi", locality: "South Extension" },
  { keyword: "private hospital", location: "Ghaziabad", city: "Ghaziabad" },
  { keyword: "industrial manufacturer", location: "Manesar", city: "Manesar" },
  { keyword: "FMCG distributor", location: "Sahibabad", city: "Sahibabad" },
];

export const DELHI_NCR_GEO_KEYWORDS = [
  "delhi",
  "new delhi",
  "chandni chowk",
  "karol bagh",
  "lajpat nagar",
  "gandhi nagar",
  "sadar bazaar",
  "nehru place",
  "kirti nagar",
  "connaught place",
  "south extension",
  "rajouri garden",
  "rohini",
  "pitampura",
  "punjabi bagh",
  "okhla",
  "bawana",
  "naraina",
  "mayapuri",
  "noida",
  "sector 18",
  "sector 62",
  "sector 63",
  "sector 65",
  "sector 104",
  "sector 125",
  "sector 135",
  "greater noida",
  "noida extension",
  "ghaziabad",
  "indirapuram",
  "vaishali",
  "vasundhara",
  "raj nagar",
  "sahibabad",
  "gurugram",
  "gurgaon",
  "manesar",
  "faridabad",
  "yamuna expressway",
  "gautam buddh nagar",
  "gautam buddha nagar",
  "ncr",
  "dl ",
  "up 201",
  "hr 122",
  "hr 121",
];

export const RAW_BUSINESS_UNVERIFIED_LABEL =
  "Business Contact — Property Interest Unverified" as const;

export const DEFAULT_PROPERTY_FILTER_OPTIONS = [
  "COMMERCIAL",
  "RESIDENTIAL",
  "PLOT",
  "STUDIO",
  "SHOP",
  "SHOWROOM",
  "OFFICE",
  "FOOD_COURT",
] as const;

/**
 * Editable default Buyer Requirement keywords (English + Hinglish).
 * Templates support `{location}` placeholder.
 */
export const DEFAULT_BUYER_REQUIREMENT_KEYWORDS: string[] = [
  "Commercial space required in {location}",
  "Looking for retail shop in {location}",
  "Showroom required in {location}",
  "Restaurant space required in {location}",
  "Office space required in {location}",
  "Looking to buy commercial property in {location}",
  "Looking to buy 2BHK in {location}",
  "Looking to buy 3BHK in {location}",
  "Residential flat required in {location}",
  "Studio apartment required in {location}",
  "Residential plot required in {location}",
  "Investment property wanted in {location}",
  "Shop chahiye in {location}",
  "Flat kharidna hai in {location}",
  "Plot chahiye in {location}",
];

/**
 * Editable default Business Expansion Prospect keywords.
 */
export const DEFAULT_EXPANSION_KEYWORDS: string[] = [
  "Restaurant brands expanding in {location}",
  "Brands seeking retail locations in {location}",
  "Companies opening new offices in {location}",
  "Retail brands looking for showroom space",
  "Franchise brands seeking commercial property",
  "Supermarket expansion plans in {location}",
  "Gym franchise expansion in {location}",
  "Brands inviting property proposals",
  "Commercial leasing requirement in {location}",
  "Upcoming retail outlets in {location}",
];

/**
 * Helper to derive IST date/hour/month bucket strings for quota accounting
 * without external timezone libraries.
 */
export function getIstBuckets(date: Date = new Date(), timeZone: string = DEFAULT_TIMEZONE): {
  dayKey: string;
  hourKey: string;
  monthKey: string;
  hourIst: number;
} {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    hour12: false,
  }).formatToParts(date);

  const map: Record<string, string> = {};
  for (const p of parts) {
    if (p.type !== "literal") map[p.type] = p.value;
  }
  const hourStr = map.hour === "24" ? "00" : map.hour || "00";
  const monthKey = `${map.year}-${map.month}`;
  const dayKey = `${monthKey}-${map.day}`;
  const hourKey = `${dayKey}T${hourStr}`;
  return {
    dayKey,
    hourKey,
    monthKey,
    hourIst: parseInt(hourStr, 10) || 0,
  };
}
