export type BusinessCode =
  | 'FARMACIA'
  | 'COMIDA'
  | 'restaurant'
  | 'store'
  | 'BOUTIQUE_ROPA';

export type ProfileKey =
  | 'pharmacy_medicines'
  | 'pharmacy_vitamins'
  | 'pharmacy_first_aid'
  | 'pharmacy_personal_care'
  | 'pharmacy_baby'
  | 'market_beverages'
  | 'market_snacks'
  | 'market_cleaning'
  | 'market_pantry'
  | 'market_fresh'
  | 'market_home'
  | 'market_pet'
  | 'fashion_clothing'
  | 'fashion_shoes'
  | 'fashion_accessories'
  | 'kawaii_stationery'
  | 'kawaii_plush'
  | 'kawaii_gifts'
  | 'food_pizzas'
  | 'food_pastas'
  | 'food_starters'
  | 'food_mains'
  | 'food_desserts'
  | 'food_beverages'
  | 'food_combos';

export type CatalogItemKind = 'retail_product' | 'food_item' | 'combo';

export interface SourceProduct {
  source: string;
  name: string;
  brand: string | null;
  description: string;
  imageUrl: string;
  tags: string[];
  suggestedPrice: number;
  kind: CatalogItemKind;
}

export interface ImageValidationResult {
  url: string;
  ok: boolean;
  status: number | null;
  contentType: string | null;
  method: 'HEAD' | 'GET' | 'NONE';
  reason: string | null;
}

export interface StoreSummary {
  storeId: string;
  storeName: string;
  businessCode: string;
  totalItems: number;
  updatedItems: number;
  imageReplacements: number;
  correctedCoreFields: number;
  correctedBranchFields: number;
}

export interface ReportPayload {
  startedAt: string;
  finishedAt: string;
  dryRun: boolean;
  totals: {
    activeStores: number;
    catalogItemsScanned: number;
    catalogItemsUpdated: number;
    imageUrlsVerified: number;
    imageUrlsInvalid: number;
    imagesReplaced: number;
    correctedCatalogCore: number;
    correctedBranchCore: number;
    genericNamesBefore: number;
    genericNamesAfter: number;
    placeholderImagesBefore: number;
    placeholderImagesAfter: number;
    invalidVisibleBefore: number;
    invalidVisibleAfter: number;
    sampleImageValidation: {
      sampleSize: number;
      valid: number;
      invalid: number;
      validRatio: number;
    };
  };
  stores: StoreSummary[];
  invalidImageEvents: Array<{
    storeName: string;
    catalogItemId: string;
    oldImageUrl: string | null;
    newImageUrl: string;
    reason: string;
  }>;
  topSamplesByBusiness: Array<{
    businessCode: string;
    storeName: string;
    itemName: string;
    brand: string | null;
    categoryName: string | null;
    imageUrl: string | null;
    price: number;
  }>;
}
