type Schema = Record<string, FieldSpecification>
type FieldSpecification = {
    required: boolean,
    multiple: boolean | FieldSpecificationCallbackMultiple
    format?: string[] | RegExp | FieldSpecificationCallbackFormat
}

type Value = string[] | string
type SingleValue = string
type FieldSpecificationCallbackMultiple = (entry: Record<string, Value>) => boolean;
type FieldSpecificationCallbackFormat = (value: SingleValue) => boolean;

interface FieldError {
    field: string,
    error: string
}

interface WorkError extends FieldError {
    entity: WorkId
}

type Rank = string
type TaxonStatus = string

type TaxonId = string
type ResourceId = string
type WorkId = string

interface TaxonBase {
    scientificNameID?: TaxonId,
    scientificName?: string,
    scientificNameAuthorship?: string,
    genericName?: string,
    infragenericEpithet?: string,
    specificEpithet?: string,
    infraspecificEpithet?: string,
    cultivarEpithet?: string,

    taxonRank?: Rank,
    taxonRemarks?: string,
    collectionCode?: ResourceId,

    taxonomicStatus?: TaxonStatus,
    acceptedNameUsageID?: TaxonId,
    acceptedNameUsage?: string,

    parentNameUsageID?: TaxonId,
    parentNameUsage?: string,
    kingdom?: string,
    phylum?: string,
    class?: string,
    order?: string,
    family?: string,
    subfamily?: string,
    genus?: string,
    subgenus?: string,
    higherClassification?: string,
    verbatimIdentification?: string,
    dynamicProperties?: string,
}

interface DynamicProperties {
    synonymUncertain?: true,
    identifiable?: false,
    indistinguishableFrom?: Array<TaxonId>,
    continuesIn?: Array<ResourceId>,
}

interface WorkingTaxon extends TaxonBase {
    // Non-standard
    scientificNameOnly?: string,
    incorrect?: WorkingTaxon,
    cluster?: string,
    parsedDynamicProperties: DynamicProperties
}

interface Taxon extends TaxonBase {
    scientificNameID: TaxonId,
    scientificName: string,
    taxonRank: Rank,
    collectionCode: ResourceId,
    taxonomicStatus: string,
    verbatimIdentification: string
}

type ResourceFlag = string;

interface ResourceMetadata {
    levels: Rank[],
    flags?: ResourceFlag[],
    includes?: ResourceId[],
    catalog?: Record<string, Value>
}

interface Resource {
    id: string,
    file: string,
    workId: string,
    metadata: ResourceMetadata,
    taxa: Record<TaxonId, Taxon>
}

interface ResourceHistory {
    txt: string,
    dwc: Array<string[][]>
}

type ResourceDiff = ResourceDiffPart[]

interface ResourceDiffPart {
    text?: string,
    original?: string,
    type: ResourceDiffType
}

declare enum ResourceDiffType {
    Added = '+',
    Deleted = '-',
    Modified = '~',
    Unchanged = '='
}

interface AmendedTaxon extends Taxon {
    colTaxonID?: string,
    colAcceptedTaxonID?: string,
    gbifTaxonID?: string,
    gbifAcceptedTaxonID?: string
}

interface AmendedResource extends Resource {
    taxa: Record<TaxonId, AmendedTaxon>
}

type TaxonMatchClassificationPath = Array<{
    name: string;
    rank: string;
}>

interface TaxonMatch {
    source: ResourceTaxonIdSource,
    id: string,
    currentId?: string,
    classificationPath: TaxonMatchClassificationPath
}

type GroupedNameMatches = Partial<Record<ResourceTaxonIdSource, Record<string, Record<TaxonId, TaxonMatch>>>>

declare enum ResourceTaxonIdSource {
    COL = 'col',
    GBIF = 'gbif'
}

declare enum ResourceTaxonIdApi {
    GNVerifier = 'gnverifier',
    ChecklistBank = 'clb'
}

declare enum ResourceProcessorSource {
    All = 'all',
    Unprocessed = 'unprocessed',
    Modified = 'modified',
    Dwc = 'dwc'
}

interface ResourceProcessorConfig {
    update: boolean,
    updateMappings: ResourceTaxonIdSource[],
    updateMappingsOnlyChanged: boolean,
    mappingsApi: ResourceTaxonIdApi
}

declare module 'ietf-language-tag-regex' {
    function createLanguageTagRegex(): RegExp
    export = createLanguageTagRegex
}
