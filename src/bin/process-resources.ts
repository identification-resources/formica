#!/usr/bin/env node

import { promises as fs, existsSync as doesFileExist } from 'fs'
import * as path from 'path'
import { spawn } from 'child_process'
import * as util from 'util'

import { csv, taxonNames } from '../index'
import { RANKS } from '../resources/parse-name'
import { prompt, promptForAnswers, numericSort, runCommand } from './util'

const { ResourceTaxonIdSource, formatClassificationPath } = taxonNames

enum ResourceTaxonIdApi {
    GNVerifier = 'gnverifier',
    ChecklistBank = 'clb'
}

export enum ResourceProcessorSource {
    All = 'all',
    Unprocessed = 'unprocessed',
    Modified = 'modified',
    Dwc = 'dwc'
}

const DWC_FIELDS: (keyof AmendedTaxon)[] = [
    'scientificNameID',
    'scientificName',
    'scientificNameAuthorship',
    'genericName',
    'infragenericEpithet',
    'specificEpithet',
    'infraspecificEpithet',
    'cultivarEpithet',

    'taxonRank',
    'taxonRemarks',
    'collectionCode',

    'taxonomicStatus',
    'acceptedNameUsageID',
    'acceptedNameUsage',

    'parentNameUsageID',
    'parentNameUsage',
    'kingdom',
    'phylum',
    'class',
    'order',
    'family',
    'subfamily',
    'genus',
    'subgenus',
    'higherClassification',
    'verbatimIdentification',

    'dynamicProperties',

    'colTaxonID',
    'gbifTaxonID',
    'colAcceptedTaxonID',
    'gbifAcceptedTaxonID'
]

const DISPLAY_FIELDS: (keyof AmendedTaxon)[] = [
    'scientificNameID',
    'taxonRank',
    'scientificName',
    'taxonomicStatus',
    'taxonRemarks',
    'colTaxonID',
    'gbifTaxonID'
]

const GBIF_RANKS: Rank[] = [
    'kingdom',
    'phyllum',
    'class',
    'order',
    'family',
    'genus',
    'species',
    'subspecies',
    'variety'
]

const GNVERIFIER_SOURCES: Record<ResourceTaxonIdSource, number> = {
    gbif: 11,
    col: 13
}

function runGnverifier (names: string, sources: ResourceTaxonIdSource[]): Promise<string> {
    const sourceArg = sources.map(source => GNVERIFIER_SOURCES[source]).join()

    return new Promise((resolve, reject) => {
        const proc = spawn('gnverifier', ['-s', sourceArg, '-f', 'compact', '-M'])
        let stdout = ''
        proc.stdout.on('data', data => { stdout += data })
        proc.stderr.pipe(process.stdout)
        proc.on('close', code => {
            if (code === 0) {
                resolve(stdout)
            } else {
                reject()
            }
        })
        proc.stdin.write(names)
        proc.stdin.end()
    })
}

const CLB_SOURCES: Record<ResourceTaxonIdSource, string> = {
    gbif: '53147',
    col: '3LXR'
}

function getBatchedFetch (limit = 20) {
    const queue: Array<(result?: unknown) => void> = []
    let count = 0

    return async function (...args: Parameters<typeof fetch>) {
        if (count >= limit) {
            await new Promise(resolve => { queue.push(resolve) })
        }

        count++
        try {
            return await fetch(...args)
        } finally {
            count--

            if (count < limit) {
                const resolver = queue.shift()
                if (resolver) {
                    resolver()
                }
            }
        }
    }
}

function runClbNameParser (taxa: Record<TaxonId, Taxon>, sources: ResourceTaxonIdSource[]): Promise<Array<[TaxonId, ResourceTaxonIdSource, string]>> {
    const fetchBatched = getBatchedFetch(50)
    const promises: Array<Promise<[TaxonId, ResourceTaxonIdSource, string]>> = []

    for (const id in taxa) {
        const { scientificName, scientificNameAuthorship: authorship, taxonRank: rank } = taxa[id]
        const params = new URLSearchParams({
            scientificName: authorship ? scientificName.slice(0, -1 - authorship.length) : scientificName,
            authorship: authorship ?? '',
            rank: rank ?? ''
        })
        const queryString = params.toString()

        for (const source of sources) {
            const url = `https://api.checklistbank.org/dataset/${CLB_SOURCES[source]}/match/nameusage?verbose=true&${queryString}`
            const promise: Promise<[TaxonId, ResourceTaxonIdSource, string]> = fetchBatched(url)
                .then(response => response.text())
                .then(response => [taxa[id].scientificNameID, source, response])

            promises.push(promise)
        }
    }

    return Promise.all(promises)
}

async function listFiles (directory: string): Promise<string[]> {
    const input = await fs.readdir(directory)
    return input.map(file => path.basename(file, '.txt')).sort(numericSort)
}

async function listUnprocessedFiles (directory: string, outputDirectory: string): Promise<string[]> {
    const input = await listFiles(directory)
    const output = new Set(await fs.readdir(outputDirectory))
    return input.filter(file => !output.has(file + '-1.csv'))
}

async function listChangedFiles (directory: string): Promise<string[]> {
    const output = await runCommand('git', ['diff', '--name-only', 'HEAD', '--', directory], {
        cwd: directory
    })
    return output.trimEnd().split('\n').map(file => path.basename(file, '.txt')).sort(numericSort)
}

async function getOldFile (file: string): Promise<string> {
    const options = {
        cwd: path.dirname(file)
    }
    const gitRoot = (await runCommand('git', ['rev-parse', '--show-toplevel'], options)).trim()
    return await runCommand('git', ['show', 'HEAD:' + path.relative(gitRoot, file)], options)
}

class ResourceProcessor {
    DIR_ROOT: string;
    DIR_TXT: string;
    DIR_DWC: string;
    FILE_PROBLEMS: string;

    MODIFIED_NAMES: Set<TaxonId> = new Set();

    constructor (collectionPath: string) {
        this.DIR_ROOT = path.resolve(collectionPath)
        this.DIR_TXT = path.join(this.DIR_ROOT, 'txt')
        this.DIR_DWC = path.join(this.DIR_ROOT, 'dwc')
        this.FILE_PROBLEMS = path.join(this.DIR_ROOT, 'problems.csv')
    }

    async run (source: ResourceProcessorSource, config: ResourceProcessorConfig): Promise<void> {
        if (source === ResourceProcessorSource.Dwc) {
            return this.runDwc(config)
        }

        const ids = await this.listWorks(source)
        for (const id of ids) {
            await this.processWork(id, config)
        }
    }

    async runDwc (config: ResourceProcessorConfig): Promise<void> {
        const files = await fs.readdir(this.DIR_DWC)
        files.sort(numericSort)

        for (const file of files) {
            const [workId, index] = path.basename(file, '.csv').split('-')
            const resource: AmendedResource = {
                id: `${workId}:${index}`,
                file: `${workId}-${index}`,
                workId,
                metadata: { levels: [] },
                taxa: {}
            }

            const filePath = path.join(this.DIR_DWC, file)
            const [header, ...rows] = csv.parseCsv(await fs.readFile(filePath, 'utf-8'))
            for (const row of rows) {
                const taxon = Object.fromEntries(header.map((h, i) => [h, row[i]]))
                resource.taxa[taxon.scientificNameID] = taxon as unknown as Taxon
            }

            await this.processResourceDwc(resource, config)
            await this.writeResourceDwc(resource)
        }
    }

    async listWorks (source: ResourceProcessorSource): Promise<string[]> {
        switch (source) {
            case ResourceProcessorSource.All:
            case ResourceProcessorSource.Dwc:
                return listFiles(this.DIR_TXT)
            case ResourceProcessorSource.Unprocessed:
                return listUnprocessedFiles(this.DIR_TXT, this.DIR_DWC)
            case ResourceProcessorSource.Modified:
                return listChangedFiles(this.DIR_TXT)
            default:
                return []
        }
    }

    async processWork (id: WorkId, config: ResourceProcessorConfig): Promise<void> {
        const resources = await this.processResources(id, config)

        await Promise.all(resources.map(resource => this.writeResourceDwc(resource)))
    }

    async writeResourceDwc (resource: AmendedResource): Promise<void> {
        const header = DWC_FIELDS
        const table: string[][] = [header]

        for (const id in resource.taxa) {
            const taxon = resource.taxa[id] as unknown as Record<string, string | undefined>
            table.push(header.map(column => taxon[column] || ''))
        }

        return fs.writeFile(path.join(this.DIR_DWC, `${resource.file}.csv`), csv.formatCsv(table, ',').trim())
    }

    async processResources (id: WorkId, config: ResourceProcessorConfig): Promise<AmendedResource[]> {
        const resources = await this.processResourceText(id, config)

        const amendedResources = []
        for (const resource of resources) {
            const results = await this.processResourceDwc(resource, config)

            const skip = await this.shouldBeSkipped(resource.id)

            if (!skip) {
                const correct = this.checkResults(results)
                if (!correct) {
                    const choice = await promptForAnswers(
                        `${resource.workId}: problems found in ${resource.id}. Skip or retry (s/r)? `,
                        ['s', 'S', 'r', 'R']
                    )

                    switch (choice) {
                        case 's':
                        case 'S': {
                            const reason = await prompt('Reason for skipping? ')
                            fs.appendFile(this.FILE_PROBLEMS, csv.formatCsv([[
                                resource.workId,
                                resource.id,
                                reason
                            ]]))
                            console.log(`${resource.workId}: skipping ${resource.id}`)
                            break
                        }

                        case 'r':
                        case 'R': {
                            console.log(`${resource.workId}: retrying ${resource.id}`)
                            return this.processResources(id, config)
                        }
                    }
                }
            }

            amendedResources.push(results)
        }

        return amendedResources
    }

    async processResourceText (id: WorkId, config: ResourceProcessorConfig): Promise<Resource[]> {
        try {
            console.log(`${id}: generating Darwin Core`)
            const filePath = path.join(this.DIR_TXT, id + '.txt')
            const file = await fs.readFile(filePath, 'utf-8')

            const { resources } = await import('../index')

            if (config.update) {
                const txt = await getOldFile(filePath)
                const dwc = await this.readResourceDwc(id)
                const newResources = resources.parseTextFile(file, id, { txt, dwc })

                const oldIndex: Record<string, string> = {}
                for (const [header, ...rows] of dwc) {
                    for (const row of rows) {
                        const id = row[header.indexOf('scientificNameID')]
                        const name = row[header.indexOf('scientificName')]
                        oldIndex[id] = name
                    }
                }

                for (const { taxa } of newResources) {
                    for (const id in taxa) {
                        if (taxa[id].scientificName !== oldIndex[id]) {
                            this.MODIFIED_NAMES.add(id)
                        }
                    }
                }

                return newResources
            } else {
                return resources.parseTextFile(file, id)
            }
        } catch (error) {
            if (error instanceof Error) {
                console.log(error.message)
            }

            await prompt(`${id}: generating Darwin Core failed, retry? `)

            // Clear cache to re-import
            const prefix = path.dirname(require.resolve('../index'))
            for (const file in require.cache) {
                if (file.startsWith(prefix)) {
                    delete require.cache[file]
                }
            }

            return this.processResourceText(id, config)
        }
    }

    async readResourceDwc (id: WorkId): Promise<Array<string[][]>> {
        const dwc = []

        for (const file of await fs.readdir(this.DIR_DWC)) {
            if (file.startsWith(id + '-')) {
                const filePath = path.join(this.DIR_DWC, file)
                dwc.push(csv.parseCsv(await getOldFile(filePath)))
            }
        }

        return dwc
    }

    async processResourceDwc (resource: Resource|AmendedResource, config: ResourceProcessorConfig): Promise<AmendedResource> {
        console.log(`${resource.workId}: matching ${resource.id}`)

        if (!Object.values(resource.taxa).length) {
            return resource as AmendedResource
        }

        // If not all mappings will be rerun and the mappings are not already provided,
        // read the existing DwC files and add the corresponding mappings.
        const hasMappings = Object.values(resource.taxa).some(taxon => 'gbifAcceptedTaxonID' in taxon || 'colAcceptedTaxonID' in taxon)
        if (!hasMappings && (config.updateMappings.length < 2 || config.updateMappingsOnlyChanged)) {
            const file = path.join(this.DIR_DWC, resource.file + '.csv')
            if (doesFileExist(file)) {
                const [header, ...rows] = csv.parseCsv(await fs.readFile(file, 'utf-8'))
                for (const row of rows) {
                    const oldTaxon = row.reduce((taxon, value, index) => {
                        taxon[header[index]] = value
                        return taxon
                    }, {} as Record<string, string>)

                    if (config.updateMappingsOnlyChanged && this.MODIFIED_NAMES.has(oldTaxon.scientificNameID)) {
                        continue
                    }

                    const taxon = resource.taxa[oldTaxon.scientificNameID] as AmendedTaxon
                    if (taxon) {
                        taxon.colTaxonID = oldTaxon.colTaxonID
                        taxon.colAcceptedTaxonID = oldTaxon.colAcceptedTaxonID
                        taxon.gbifTaxonID = oldTaxon.gbifTaxonID
                        taxon.gbifAcceptedTaxonID = oldTaxon.gbifAcceptedTaxonID
                    }
                }
            }
        }

        if (config.updateMappings.length === 0) {
            return resource as AmendedResource
        }

        const filteredResults = config.mappingsApi === ResourceTaxonIdApi.ChecklistBank
            ? await this.getClbNameParserResults(resource, config)
            : await this.getGnverifierResults(resource, config)

        const { taxonNames: { amendResource, groupNameMatches } } = await import('../index')
        const groupedNameMatches = groupNameMatches(filteredResults)

        const amendedResource: AmendedResource = { ...resource, taxa: { ...resource.taxa } }
        for (const key in groupedNameMatches) {
            const source = key as ResourceTaxonIdSource

            const matches = await this.selectPrefixes(resource, groupedNameMatches[source] as Record<string, Record<TaxonId, TaxonMatch>>, source)
            amendResource(amendedResource, source, matches)
        }

        return amendedResource
    }

    async getGnverifierResults (resource: Resource|AmendedResource, config: ResourceProcessorConfig): Promise<Record<TaxonId, TaxonMatch[]>> {
        const filteredResults: Record<TaxonId, TaxonMatch[]> = {}
        const taxonNames: Record<string, TaxonId[]> = {}
        const names = new Set()
        for (const id in resource.taxa) {
            if (config.update && config.updateMappingsOnlyChanged && !this.MODIFIED_NAMES.has(id)) {
                continue
            }

            const originalName = resource.taxa[id].scientificName

            // Account for name parsing bug, see https://github.com/gnames/gnverifier/issues/148
            const name = originalName.replace(/\s?×\s?/, ' × ').trim()

            if (!taxonNames[name]) { taxonNames[name] = [] }
            taxonNames[name].push(id)

            names.add(name)
            filteredResults[id] = []
        }

        const result = await runGnverifier(Array.from(names).join('\n'), config.updateMappings)
        for (const results of result.trim().split('\n')) {
            interface MatchScoreDetails {
                cardinalityScore: number;
                parsingQualityScore: number;
            }

            interface Match {
                currentRecordId: string;
                dataSourceId: number;
                matchedName: string;
                recordId: string;
                sortScore: number;
                isSynonym: boolean;
                classificationPath: string;
                classificationRanks: string;
                scoreDetails: MatchScoreDetails;
            }

            const { name, results: matches } = JSON.parse(results)

            if (!matches) {
                continue
            }

            // Fix author scoring for some species
            matches.sort((a: Match, b: Match) => {
                // See https://github.com/gnames/gnverifier/issues/162
                const scoreA = a.sortScore + 0.1 * a.scoreDetails.parsingQualityScore
                const scoreB = b.sortScore + 0.1 * b.scoreDetails.parsingQualityScore

                if (scoreA !== scoreB) {
                    return scoreB - scoreA
                }

                // see https://github.com/gnames/gnverifier/issues/129
                return name === a.matchedName ? -1 : name === b.matchedName ? 1 : 0
            })

            for (const match of matches as Match[]) {
                const source = match.dataSourceId
                const currentRank = match.classificationRanks.split('|').pop()

                if (match.scoreDetails.cardinalityScore === 0) {
                    // Rank mismatch
                    continue
                } else if (source === 11 && currentRank === 'species' && match.classificationPath.endsWith(' spec')) {
                    // GBIF species like "Nomada spec"
                    continue
                }

                const classificationRanks = match.classificationRanks.split('|')
                const classificationPath = match.classificationPath.split('|').map((name, i) => ({ name, rank: classificationRanks[i] }))

                for (const loirId of taxonNames[name]) {
                    const taxon = resource.taxa[loirId]

                    if (source === 11 && !GBIF_RANKS.includes(taxon.taxonRank)) {
                        // Exclude GBIF matches for ranks that are not in GBIF
                        continue
                    } else if (!match.isSynonym && currentRank !== taxon.taxonRank) {
                        // Exclude matches with rank mismatches (only possible
                        // for non-synonyms).
                        continue
                    }

                    // https://github.com/gnames/gnverifier/issues/156
                    if (source === 1 || source === 13 && match.recordId !== match.currentRecordId) {
                        const [a, b, c] = match.recordId.split('|')
                        if (b && c) {
                            if (a !== c || b !== match.currentRecordId) {
                                throw new Error(`Unexpected recordId format ${match.recordId}`)
                            }

                            match.recordId = a
                        }
                    }

                    if (!filteredResults[loirId]) {
                        filteredResults[loirId] = []
                    }

                    filteredResults[loirId].push({
                        source: source === 11 ? ResourceTaxonIdSource.GBIF : ResourceTaxonIdSource.COL,
                        id: match.recordId,
                        currentId: match.currentRecordId,
                        classificationPath
                    })
                }
            }
        }

        return filteredResults
    }

    async getClbNameParserResults (resource: Resource|AmendedResource, config: ResourceProcessorConfig): Promise<Record<TaxonId, TaxonMatch[]>> {
        const filteredResults: Record<TaxonId, TaxonMatch[]> = {}

        const result = await runClbNameParser(resource.taxa, config.updateMappings)
        for (const [loirId, source, results] of result) {
            interface MatchTaxon {
                id: string;
                name: string;
                rank: string;
                status: string;
            }

            interface MatchUsage extends MatchTaxon {
                classification: MatchTaxon[];
            }

            const { match, type: matchType, usage, alternatives = [] } = JSON.parse(results)

            if (!match) {
                continue
            }

            filteredResults[loirId] = []

            const matches = [usage, ...alternatives]
            for (const match of matches as MatchUsage[]) {
                const isSynonym = match.status !== 'accepted' && match.status !== 'provisionally accepted'
                const currentRank = isSynonym ? match.classification[0].rank : match.rank
                const currentName = isSynonym ? match.classification[0].name : match.name
                const currentId = isSynonym ? match.classification[0].id : match.id

                if (matchType === 'higherrank') {
                    // Rank mismatch
                    continue
                } if (source === ResourceTaxonIdSource.GBIF && currentRank === 'species' && currentName.endsWith(' spec')) {
                    // GBIF species like "Nomada spec"
                    continue
                }

                const taxon = resource.taxa[loirId]
                if (source === ResourceTaxonIdSource.GBIF && !GBIF_RANKS.includes(taxon.taxonRank)) {
                    // Exclude GBIF matches for ranks that are not in GBIF
                    continue
                } else if (source === ResourceTaxonIdSource.GBIF && !isSynonym && currentRank !== taxon.taxonRank) {
                    // Exclude matches with rank mismatches (only possible
                    // for non-synonyms).
                    continue
                }

                filteredResults[loirId].push({
                    source,
                    id: match.id,
                    currentId: currentId,
                    classificationPath: match.classification.map(({ name, rank }) => ({ name, rank })).reverse()
                })
            }
        }

        return filteredResults
    }

    async selectPrefixes (resource: Resource, groupedNameMatches: Record<string, Record<TaxonId, TaxonMatch>>, source: ResourceTaxonIdSource): Promise<Record<TaxonId, TaxonMatch>> {
        const prefixes = Object.keys(groupedNameMatches)
        if (prefixes.length === 0) {
            return {}
        } else if (prefixes.length === 1) {
            return groupedNameMatches[prefixes[0]]
        }

        // Count total mapped taxa
        const mappedTaxa: Record<TaxonId, boolean> = {}
        for (const prefix of prefixes) {
            for (const taxon in groupedNameMatches[prefix]) {
                mappedTaxa[taxon] = true
            }
        }
        const missedTaxonCount = Object.keys(mappedTaxa).length - Object.keys(groupedNameMatches[prefixes[0]]).length

        if (missedTaxonCount === 0) {
            // Multiple prefixes but the first one maps all taxa (not counting that are unmapped in all prefixes)
            return groupedNameMatches[prefixes[0]]
        }

        console.error(`${resource.workId}: source ${source} results in multiple prefixes`)

        let choice
        if (missedTaxonCount <= 5) {
            console.error(`  Most common prefix misses ${missedTaxonCount} taxa: automatically selecting most common prefix...`)
            choice = '1'
        } else {
            for (let i = 0; i < prefixes.length; i++) {
                const prefix = prefixes[i]
                const taxa = groupedNameMatches[prefix]
                const taxonIds = Object.keys(taxa)

                console.error(`  [${i + 1}] ${prefix} (${taxonIds.length} taxa)`)
                for (let j = 0; j < Math.min(9, taxonIds.length); j++) {
                    const taxonId = taxonIds[j]
                    const taxon = resource.taxa[taxonId]
                    const match = taxa[taxonId]
                    console.error(`      taxon: ${taxonId} "${taxon.scientificName}" - ${formatClassificationPath(match.classificationPath)}`)
                }
                if (taxonIds.length > 9) {
                    console.error(`      ...`)
                }
            }

            do {
                choice = await prompt(`  Select prefixes (1-${prefixes.length})? `)
            } while (!/^(|\d+(,\d+)*)$/.test(choice))
        }

        console.error(`  Applying selection...`)

        if (choice === '') {
            return {}
        }

        const matches: Record<TaxonId, TaxonMatch> = {}
        for (const i of choice.split(',')) {
            const prefix = prefixes[parseInt(i) - 1]
            const taxa = groupedNameMatches[prefix]
            for (const id in taxa) {
                if (id in matches) {
                    continue
                }
                matches[id] = taxa[id]
            }
        }

        return matches
    }

    checkResults (resource: AmendedResource): boolean {
        let correct = true
        const missing = []

        for (const id in resource.taxa) {
            const taxon = resource.taxa[id]
            if (taxon.taxonomicStatus !== 'accepted') { continue }

            if (!taxon.colTaxonID && GBIF_RANKS.includes(taxon.taxonRank)) {
                correct = false
                missing.push({
                    ...taxon,
                    taxonomicStatus: taxon.scientificName.includes('×') ? 'hybrid' : undefined
                })
            }
        }

        if (missing.length) {
            missing.sort((a, b) => {
                const rankDiff = RANKS.indexOf(a.taxonRank) - RANKS.indexOf(b.taxonRank)
                const hybridDiff = (a.scientificName.includes('×') ? 1 : 0) - (b.scientificName.includes('×') ? 1 : 0)
                return rankDiff || hybridDiff
            })

            console.table(missing, DISPLAY_FIELDS)
        }

        return correct
    }

    async shouldBeSkipped (id: ResourceId): Promise<boolean> {
        const problems = csv.parseCsv(await fs.readFile(this.FILE_PROBLEMS, 'utf8'))
        return problems.some(([_work, resource, _problem]) => resource === id)
    }
}

function main (): void {
    const args = util.parseArgs({
        options: {
            source: {
                type: 'string',
                short: 's',
                default: 'unprocessed'
            },
            'keep-mappings': {
                type: 'boolean',
                short: 'k'
            },
            'only-updated-mappings': {
                type: 'boolean',
                short: 'o'
            },
            'update-mappings': {
                type: 'string',
                short: 'u',
                multiple: true
            },
            'mapping-api': {
                type: 'string',
                default: 'gnverifier'
            }
        },
        allowPositionals: true
    })

    if (!Object.values(ResourceProcessorSource).includes(args.values.source as ResourceProcessorSource)) {
        throw new Error(`Unknown argument "--source ${args.values.source}"`)
    }

    const mappingSources = Object.values(ResourceTaxonIdSource)

    let updateMappings = mappingSources
    if (args.values['keep-mappings']) {
        if (args.values['update-mappings']) {
            throw new Error('Cannot provide both --keep-mappings (-k) and --update-mappings (-u)')
        }
        if (args.values['only-updated-mappings']) {
            throw new Error('Cannot provide both --keep-mappings (-k) and --only-updated-mappings (-o)')
        }

        updateMappings = [] as ResourceTaxonIdSource[]
    } else if (args.values['update-mappings']) {
        for (const source of args.values['update-mappings']) {
            if (!mappingSources.includes(source as ResourceTaxonIdSource)) {
                throw new Error(`Unknown argument "--update-mappings ${args.values.source}"`)
            }
        }

        updateMappings = args.values['update-mappings'] as ResourceTaxonIdSource[]
    }

    if (args.values['only-updated-mappings']) {
        if (args.values.source !== ResourceProcessorSource.All && args.values.source !== ResourceProcessorSource.Modified) {
            throw new Error('Can only provide --only-updated-mappings (-o) with --source all or --source modified')
        }
    }

    if (!Object.values(ResourceTaxonIdApi).includes(args.values['mapping-api'] as ResourceTaxonIdApi)) {
        throw new Error(`Unknown argument "--mapping-api ${args.values['mapping-api']}"`)
    }

    const processor = new ResourceProcessor(args.positionals[0])
    process.on('exit', () => {
        process.stdout.write('\n')
    })

    const source = args.values.source as ResourceProcessorSource
    const config: ResourceProcessorConfig = {
        update: source === ResourceProcessorSource.All || source === ResourceProcessorSource.Modified,
        updateMappings,
        updateMappingsOnlyChanged: !!args.values['only-updated-mappings'],
        mappingsApi: args.values['mapping-api'] as ResourceTaxonIdApi
    }

    processor.run(source, config).catch(error => {
        console.error(error)
        process.exit(1)
    })
}

main()
