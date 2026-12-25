export type NormalizedCategoryGroup =
  | "JEWELLERY"
  | "SAREE_AND_TEXTILE"
  | "FASHION_AND_APPAREL"
  | "FOOD_AND_HOSPITALITY"
  | "AUTOMOBILE"
  | "FURNITURE_AND_INTERIORS"
  | "MANUFACTURING"
  | "INDUSTRIAL"
  | "ELECTRONICS"
  | "WHOLESALE"
  | "DISTRIBUTION"
  | "CORPORATE"
  | "HEALTHCARE"
  | "EDUCATION"
  | "LOGISTICS"
  | "REAL_ESTATE_RELATED_BUSINESS"
  | "OTHER";

export const NORMALIZED_CATEGORY_LABELS: Record<NormalizedCategoryGroup, string> = {
  JEWELLERY: "Jewellery",
  SAREE_AND_TEXTILE: "Saree & Textile",
  FASHION_AND_APPAREL: "Fashion & Apparel",
  FOOD_AND_HOSPITALITY: "Food & Hospitality",
  AUTOMOBILE: "Automobile",
  FURNITURE_AND_INTERIORS: "Furniture & Interiors",
  MANUFACTURING: "Manufacturing",
  INDUSTRIAL: "Industrial",
  ELECTRONICS: "Electronics",
  WHOLESALE: "Wholesale",
  DISTRIBUTION: "Distribution",
  CORPORATE: "Corporate",
  HEALTHCARE: "Healthcare",
  EDUCATION: "Education",
  LOGISTICS: "Logistics",
  REAL_ESTATE_RELATED_BUSINESS: "Real Estate Related Business",
  OTHER: "Other",
};

interface CategoryRule {
  group: NormalizedCategoryGroup;
  patterns: RegExp[];
}

/**
 * Ordered specificity rules: more specific business domains are evaluated
 * before generic trade suffixes like "wholesaler", "manufacturer", or "showroom".
 */
const CATEGORY_RULES: CategoryRule[] = [
  {
    group: "JEWELLERY",
    patterns: [
      /\bjeweller/i,
      /\bjewel(?:ry|lery)\b/i,
      /\bgold\s+(?:shop|store|showroom|house|smith|ornaments?)\b/i,
      /\bdiamond\s+(?:shop|store|showroom|jewel)/i,
      /\bsilver\s+jewel/i,
      /\bgems?\s*(?:&|and)?\s*jewel/i,
      /\bbridal\s+jewel/i,
      /\b(?:kundan|polki|hallmark)\b/i,
    ],
  },
  {
    group: "SAREE_AND_TEXTILE",
    patterns: [
      /\bsaree/i,
      /\bsari\b/i,
      /\blehenga\b/i,
      /\btextile/i,
      /\bhandloom/i,
      /\bsilk\s+(?:house|emporium|store|shop|showroom)\b/i,
      /\bfabric\b/i,
      /\bethnic\s+wear\b/i,
      /\bsuit\s*(?:&|and)\s*saree/i,
    ],
  },
  {
    group: "FASHION_AND_APPAREL",
    patterns: [
      /\bclothing\b/i,
      /\bgarment/i,
      /\bfashion\b/i,
      /\bapparel\b/i,
      /\bboutique\b/i,
      /\bmenswear\b/i,
      /\bwomenswear\b/i,
      /\bkidswear\b/i,
      /\buniform\b/i,
      /\bhosiery\b/i,
      /\bfootwear\b/i,
      /\bshoe\s+(?:store|showroom|shop)\b/i,
      /\bdress\s+(?:material|shop|store)\b/i,
      /\btailor/i,
    ],
  },
  {
    group: "FOOD_AND_HOSPITALITY",
    patterns: [
      /\brestaurant/i,
      /\bfast\s+food\b/i,
      /\bcafe\b/i,
      /\bcoffee\s+shop\b/i,
      /\bbakery\b/i,
      /\bsweet\s+(?:shop|house|mart)\b/i,
      /\bmithai\b/i,
      /\bcatering\b/i,
      /\bbanquet\b/i,
      /\bhotel\b/i,
      /\bresort\b/i,
      /\bfood\s+(?:court|franchise|outlet|chain|joint|plaza)\b/i,
      /\bdhaba\b/i,
      /\bbistro\b/i,
      /\bpizza\b/i,
      /\bburger\b/i,
      /\bice\s+cream\b/i,
      /\bhospitality\b/i,
    ],
  },
  {
    group: "AUTOMOBILE",
    patterns: [
      /\bautomobile/i,
      /\bautomotive\b/i,
      /\bcar\s+(?:dealer|dealership|showroom|service|repair|wash|accessories)\b/i,
      /\bluxury\s+car\b/i,
      /\bauto\s*(?:parts|mobile|dealer|agency|service)\b/i,
      /\bmotor\s*(?:company|dealer|showroom|works|garage)\b/i,
      /\bbike\s+(?:showroom|dealer)\b/i,
      /\btwo\s+wheeler\b/i,
      /\btyre\b/i,
      /\bev\s+(?:showroom|dealer)\b/i,
    ],
  },
  {
    group: "FURNITURE_AND_INTERIORS",
    patterns: [
      /\bfurniture/i,
      /\binterior\s*(?:design|designer|decor|company|studio)?\b/i,
      /\bmodular\s+kitchen\b/i,
      /\bhome\s+decor\b/i,
      /\bfurnishing/i,
      /\bmattress/i,
      /\bplywood\b/i,
      /\btimber\b/i,
      /\bupholstery\b/i,
      /\bcurtain/i,
      /\bwardrobe\b/i,
    ],
  },
  {
    group: "ELECTRONICS",
    patterns: [
      /\belectronic/i,
      /\belectrical/i,
      /\bhome\s+appliance/i,
      /\bmobile\s+(?:phone\s+)?(?:store|shop|showroom)\b/i,
      /\bcomputer\s+(?:store|shop|hardware|sales)\b/i,
      /\bit\s+hardware\b/i,
      /\bcctv\b/i,
      /\bsolar\s+(?:panel|energy|system)\b/i,
      /\binverter\b/i,
      /\bled\s+(?:light|tv|display)\b/i,
    ],
  },
  {
    group: "INDUSTRIAL",
    patterns: [
      /\bindustrial\b/i,
      /\bmachinery\b/i,
      /\bengineering\s+(?:works|company|equipment|products)\b/i,
      /\btool\s*(?:room|s|manufacturer|supplier)\b/i,
      /\bsteel\s+(?:plant|works|supplier|trader|rolling)\b/i,
      /\bmetal\s+(?:works|fabrication|supplier)\b/i,
      /\bboiler\b/i,
      /\bpump\s+(?:manufacturer|supplier|dealer)\b/i,
      /\bgenerator\b/i,
      /\bchemical\s+(?:company|supplier|manufacturer)\b/i,
      /\bhydraulic\b/i,
      /\bpneumatic\b/i,
      /\bautomation\s+equipment\b/i,
    ],
  },
  {
    group: "MANUFACTURING",
    patterns: [
      /\bmanufactur/i,
      /\bfactory\b/i,
      /\bfabrication\b/i,
      /\bpackaging\b/i,
      /\bexport\s+house\b/i,
      /\bproduction\s+(?:unit|house|company)\b/i,
      /\bmilling\b/i,
      /\bprinting\s+press\b/i,
      /\bplastic\s+(?:moulding|molding|products|industry)\b/i,
    ],
  },
  {
    group: "LOGISTICS",
    patterns: [
      /\blogistics\b/i,
      /\bwarehous/i,
      /\btransport/i,
      /\bcourier\b/i,
      /\bfreight\b/i,
      /\bcargo\b/i,
      /\bpackers?\s*(?:&|and)?\s*movers?\b/i,
      /\bcold\s+storage\b/i,
      /\bsupply\s+chain\b/i,
    ],
  },
  {
    group: "HEALTHCARE",
    patterns: [
      /\bhospital\b/i,
      /\bclinic\b/i,
      /\bdiagnostic/i,
      /\bhealthcare\b/i,
      /\bmedical\s+(?:centre|center|store|shop)\b/i,
      /\bpharmacy\b/i,
      /\bchemist\b/i,
      /\bdental\b/i,
      /\bpathology\b/i,
      /\bnursing\s+home\b/i,
      /\boptical\b/i,
      /\bpharma\b/i,
    ],
  },
  {
    group: "EDUCATION",
    patterns: [
      /\bschool\b/i,
      /\bcoaching\b/i,
      /\beducation\b/i,
      /\btraining\s+(?:institute|centre|center|academy)\b/i,
      /\bacademy\b/i,
      /\bcollege\b/i,
      /\buniversity\b/i,
      /\bpreschool\b/i,
      /\btuition\b/i,
      /\binstitute\b/i,
    ],
  },
  {
    group: "REAL_ESTATE_RELATED_BUSINESS",
    patterns: [
      /\breal\s+estate\b/i,
      /\bproperty\s+(?:dealer|consultant|advisor|management|broker)\b/i,
      /\brealtor\b/i,
      /\bbuilder\b/i,
      /\bdeveloper\b/i,
      /\bconstruction\s+(?:company|contractor|firm)\b/i,
      /\barchitect/i,
      /\bcoworking\b/i,
      /\bco-working\b/i,
    ],
  },
  {
    group: "DISTRIBUTION",
    patterns: [
      /\bdistributor\b/i,
      /\bdistribution\b/i,
      /\bfmcg\b/i,
      /\bstockist\b/i,
      /\bimport\s*(?:&|and|\/)?\s*export\b/i,
      /\bc\s*&\s*f\s+agent\b/i,
    ],
  },
  {
    group: "WHOLESALE",
    patterns: [
      /\bwholesal/i,
      /\bwholesale\s+trader\b/i,
      /\bhardware\s+(?:store|shop|merchant|supplier)\b/i,
      /\bbuilding\s+material/i,
      /\bmarble\s*(?:&|and)?\s*granite\b/i,
      /\bsanitary\s*ware\b/i,
      /\btiles?\s+(?:showroom|store|dealer)\b/i,
      /\bpaint\s+(?:store|dealer|shop)\b/i,
      /\btrader\b/i,
      /\bmerchant\b/i,
    ],
  },
  {
    group: "CORPORATE",
    patterns: [
      /\bcorporate\s*(?:office|business|hub|park|services)?\b/i,
      /\bit\s+company\b/i,
      /\bsoftware\s+company\b/i,
      /\bconsultancy\b/i,
      /\bconsulting\b/i,
      /\bchartered\s+accountant\b/i,
      /\blaw\s+firm\b/i,
      /\badvertising\s+agency\b/i,
      /\bmarketing\s+agency\b/i,
      /\bdigital\s+marketing\b/i,
      /\bfinancial\s+services\b/i,
      /\binsurance\s+(?:company|agency|broker)\b/i,
      /\bstaffing\b/i,
      /\brecruitment\b/i,
      /\bbpo\b/i,
    ],
  },
];

function classifyText(text?: string | null): NormalizedCategoryGroup {
  const cleaned = String(text || "").trim();
  if (!cleaned) return "OTHER";

  // Direct canonical enum key match (e.g. "JEWELLERY", "FASHION_AND_APPAREL")
  const upper = cleaned.toUpperCase().replace(/[\s-]+/g, "_");
  if (upper in NORMALIZED_CATEGORY_LABELS) {
    return upper as NormalizedCategoryGroup;
  }

  for (const rule of CATEGORY_RULES) {
    if (rule.patterns.some((rx) => rx.test(cleaned))) {
      return rule.group;
    }
  }
  return "OTHER";
}

/**
 * Centralized intelligent category normalization.
 * Evaluates provider `businessCategory` first; falls back to `searchKeyword`
 * when provider label is missing or too generic.
 * Never overwrites original provider fields.
 */
export function normalizeBusinessCategory(
  businessCategory?: string | null,
  searchKeyword?: string | null,
): NormalizedCategoryGroup {
  const fromProvider = classifyText(businessCategory);
  if (fromProvider !== "OTHER") return fromProvider;
  const fromKeyword = classifyText(searchKeyword);
  if (fromKeyword !== "OTHER") return fromKeyword;
  return "OTHER";
}

export function getNormalizedCategoryLabel(group: NormalizedCategoryGroup): string {
  return NORMALIZED_CATEGORY_LABELS[group] || "Other";
}

const KNOWN_NCR_LOCALITIES: Array<{ pattern: RegExp; locality: string; city?: string }> = [
  { pattern: /\bchandni\s+chowk\b/i, locality: "Chandni Chowk", city: "Delhi" },
  { pattern: /\bkarol\s+bagh\b/i, locality: "Karol Bagh", city: "Delhi" },
  { pattern: /\bgandhi\s+nagar\b/i, locality: "Gandhi Nagar", city: "Delhi" },
  { pattern: /\blajpat\s+nagar\b/i, locality: "Lajpat Nagar", city: "Delhi" },
  { pattern: /\bkirti\s+nagar\b/i, locality: "Kirti Nagar", city: "Delhi" },
  { pattern: /\bnehru\s+place\b/i, locality: "Nehru Place", city: "Delhi" },
  { pattern: /\bconnaught\s+place\b|\bcp\b/i, locality: "Connaught Place", city: "New Delhi" },
  { pattern: /\bsouth\s+extension\b/i, locality: "South Extension", city: "Delhi" },
  { pattern: /\brajouri\s+garden\b/i, locality: "Rajouri Garden", city: "Delhi" },
  { pattern: /\bsadar\s+baza+r\b/i, locality: "Sadar Bazaar", city: "Delhi" },
  { pattern: /\brohini\b/i, locality: "Rohini", city: "Delhi" },
  { pattern: /\bpitampura\b/i, locality: "Pitampura", city: "Delhi" },
  { pattern: /\bpunjabi\s+bagh\b/i, locality: "Punjabi Bagh", city: "Delhi" },
  { pattern: /\bokhla\b/i, locality: "Okhla Industrial Area", city: "Delhi" },
  { pattern: /\bbawana\b/i, locality: "Bawana Industrial Area", city: "Delhi" },
  { pattern: /\bnaraina\b/i, locality: "Naraina", city: "Delhi" },
  { pattern: /\bmayapuri\b/i, locality: "Mayapuri", city: "Delhi" },
  { pattern: /\bgreater\s+kailash\b|\bgk[\s-]?[12i]+\b/i, locality: "Greater Kailash", city: "New Delhi" },
  { pattern: /\bhauz\s+khas\b/i, locality: "Hauz Khas", city: "New Delhi" },
  { pattern: /\bsaket\b/i, locality: "Saket", city: "New Delhi" },
  { pattern: /\bvasant\s+kunj\b/i, locality: "Vasant Kunj", city: "New Delhi" },
  { pattern: /\bjanakpuri\b/i, locality: "Janakpuri", city: "Delhi" },
  { pattern: /\bpash?chim\s+vihar\b/i, locality: "Paschim Vihar", city: "Delhi" },
  { pattern: /\bpreet\s+vihar\b/i, locality: "Preet Vihar", city: "Delhi" },
  { pattern: /\bshahdara\b/i, locality: "Shahdara", city: "Delhi" },
  { pattern: /\bchandni\s+mahal\b/i, locality: "Chandni Mahal", city: "Delhi" },
  { pattern: /\bnoida\s+expressway\b/i, locality: "Noida Expressway", city: "Noida" },
  { pattern: /\bsector[\s\-]*18\b/i, locality: "Sector 18", city: "Noida" },
  { pattern: /\bsector[\s\-]*62\b/i, locality: "Sector 62", city: "Noida" },
  { pattern: /\bsector[\s\-]*63\b/i, locality: "Sector 63", city: "Noida" },
  { pattern: /\bsector[\s\-]*65\b/i, locality: "Sector 65", city: "Noida" },
  { pattern: /\bsector[\s\-]*104\b/i, locality: "Sector 104", city: "Noida" },
  { pattern: /\bsector[\s\-]*125\b/i, locality: "Sector 125", city: "Noida" },
  { pattern: /\bsector[\s\-]*135\b/i, locality: "Sector 135", city: "Noida" },
  { pattern: /\bgreater\s+noida\s+west\b/i, locality: "Greater Noida West", city: "Greater Noida West" },
  { pattern: /\bnoida\s+extension\b/i, locality: "Noida Extension", city: "Noida Extension" },
  { pattern: /\byamuna\s+expressway\b/i, locality: "Yamuna Expressway", city: "Yamuna Expressway" },
  { pattern: /\bgreater\s+noida\b/i, locality: "Greater Noida", city: "Greater Noida" },
  { pattern: /\bindirapuram\b/i, locality: "Indirapuram", city: "Ghaziabad" },
  { pattern: /\bvaishali\b/i, locality: "Vaishali", city: "Ghaziabad" },
  { pattern: /\bvasundhara\b/i, locality: "Vasundhara", city: "Ghaziabad" },
  { pattern: /\bsahibabad\b/i, locality: "Sahibabad", city: "Ghaziabad" },
  { pattern: /\braj\s+nagar\b/i, locality: "Raj Nagar", city: "Ghaziabad" },
  { pattern: /\bmanesar\b/i, locality: "Manesar", city: "Manesar" },
  { pattern: /\bcyber\s+city\b|\bdlf\s+phase/i, locality: "DLF Cyber City", city: "Gurugram" },
  { pattern: /\bsohna\s+road\b/i, locality: "Sohna Road", city: "Gurugram" },
  { pattern: /\bmg\s+road\b/i, locality: "MG Road", city: "Gurugram" },
  { pattern: /\bsector[\s\-]*(\d{1,3})\b/i, locality: "Sector $1" },
];

export function extractCityFromText(text?: string | null): string | undefined {
  if (!text) return undefined;
  const lower = text.toLowerCase();
  if (lower.includes("greater noida west")) return "Greater Noida West";
  if (lower.includes("greater noida")) return "Greater Noida";
  if (lower.includes("noida extension")) return "Noida Extension";
  if (lower.includes("yamuna expressway")) return "Yamuna Expressway";
  if (lower.includes("noida")) return "Noida";
  if (lower.includes("indirapuram")) return "Indirapuram";
  if (lower.includes("vaishali")) return "Vaishali";
  if (lower.includes("sahibabad")) return "Sahibabad";
  if (lower.includes("ghaziabad")) return "Ghaziabad";
  if (lower.includes("manesar")) return "Manesar";
  if (lower.includes("gurugram") || lower.includes("gurgaon")) return "Gurugram";
  if (lower.includes("faridabad")) return "Faridabad";
  if (lower.includes("new delhi")) return "New Delhi";
  if (lower.includes("delhi")) return "Delhi";
  return undefined;
}

export function extractLocalityFromAddress(
  address?: string | null,
  city?: string | null,
): string | undefined {
  const addr = String(address || "").trim();
  if (!addr) return undefined;

  for (const item of KNOWN_NCR_LOCALITIES) {
    const match = addr.match(item.pattern);
    if (match) {
      if (item.locality === "Sector $1" && match[1]) {
        return `Sector ${match[1]}`;
      }
      return item.locality;
    }
  }

  // Fallback: inspect comma-separated segments in address excluding city/state/pincode
  const segments = addr
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const cityLower = String(city || "").trim().toLowerCase();
  for (let i = segments.length - 1; i >= 0; i--) {
    const seg = segments[i];
    const low = seg.toLowerCase();
    if (
      /^\d{6}$/.test(low) ||
      low === "india" ||
      low === "delhi" ||
      low === "new delhi" ||
      low === "uttar pradesh" ||
      low === "haryana" ||
      (cityLower && low === cityLower) ||
      /^(?:delhi|new delhi|noida|greater noida|ghaziabad|gurugram|gurgaon|faridabad)\s*\d*$/i.test(low)
    ) {
      continue;
    }
    if (seg.length >= 3 && seg.length <= 48 && !/^(?:shop|plot|block|floor|near|opp|building|tower)/i.test(seg)) {
      return seg.replace(/\s+\d{6}$/, "").trim();
    }
  }

  return undefined;
}

export interface BusinessLocationDetails {
  requestedSearchLocation?: string;
  actualCity?: string;
  businessLocality?: string;
  actualLocationLabel?: string;
  diversityLocationKey: string;
}

/**
 * Resolves actual business city/locality strictly from actual address/city fields
 * without mutating or conflating `searchLocation` (requested search location).
 */
export function resolveBusinessLocationDetails(input: {
  businessAddress?: string | null;
  city?: string | null;
  state?: string | null;
  businessLocality?: string | null;
  interestedLocation?: string | null;
  searchLocation?: string | null;
}): BusinessLocationDetails {
  const requestedSearchLocation = input.searchLocation?.trim() || undefined;
  const actualCity =
    input.city?.trim() ||
    extractCityFromText(input.businessAddress) ||
    undefined;

  let businessLocality =
    input.businessLocality?.trim() ||
    extractLocalityFromAddress(input.businessAddress, actualCity) ||
    undefined;

  // Avoid duplicate "Indirapuram, Indirapuram"
  if (
    businessLocality &&
    actualCity &&
    businessLocality.toLowerCase() === actualCity.toLowerCase()
  ) {
    businessLocality = undefined;
  }

  const actualLocationLabel =
    businessLocality && actualCity
      ? `${businessLocality}, ${actualCity}`
      : actualCity || businessLocality || input.interestedLocation?.trim() || undefined;

  const diversityLocationKey = (
    actualLocationLabel ||
    requestedSearchLocation ||
    "Unknown"
  ).trim();

  return {
    requestedSearchLocation,
    actualCity,
    businessLocality,
    actualLocationLabel,
    diversityLocationKey,
  };
}

export class LeadNormalizationService {
  normalizeCategory(
    businessCategory?: string | null,
    searchKeyword?: string | null,
  ): NormalizedCategoryGroup {
    return normalizeBusinessCategory(businessCategory, searchKeyword);
  }

  getCategoryLabel(group: NormalizedCategoryGroup): string {
    return getNormalizedCategoryLabel(group);
  }

  resolveLocation(input: {
    businessAddress?: string | null;
    city?: string | null;
    state?: string | null;
    businessLocality?: string | null;
    interestedLocation?: string | null;
    searchLocation?: string | null;
  }): BusinessLocationDetails {
    return resolveBusinessLocationDetails(input);
  }
}

export const leadNormalizationService = new LeadNormalizationService();
