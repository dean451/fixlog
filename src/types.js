// The usual types of problem for a community, split by who would be called to fix it. Each board can change its own list
// under Manage > Community. "Other" is always there.
export const HOA_TYPES = ['Water leak', 'Plumbing', 'Drainage and standing water', 'Electrical', 'Lighting', 'Heating and cooling', 'Roof and gutters', 'Walls, siding and paint', 'Windows and doors',
  'Stairs, railings and walkways', 'Gates, fences and locks', 'Parking and towing', 'Landscaping and trees', 'Pool and shared areas', 'Trash and cleaning', 'Pests and animals', 'Mailboxes and packages', 'Fire and life safety', 'Other'];
// Communities that saved their settings before the longer list still have these, though nobody chose them.
export const OLD_TYPES = ['Plumbing', 'Electrical', 'Building exterior', 'Landscaping', 'Gates and parking', 'Pool and amenities', 'Other'];

// Suggests a type from what someone wrote. The first match wins, so the more specific ones come first. It is only a
// suggestion: the board can change it, and it never decides what is urgent.
const HINTS = [
  ['Fire and life safety', /\b(fire|smoke|sprinkler head|extinguishers?|carbon monoxide|gas (smell|leak|odou?r)|smell(s|ing)? (of |like )?gas|exit signs?|alarms?)\b/],
  ['Pests and animals', /\b(roach(es)?|rats?|mice|mouse|rodents?|termites?|ants?|wasps?|bees?|hornets?|bed ?bugs?|bugs|mosquito(es)?|raccoons?|squirrels?|possums?|snakes?|pests?|infestation|stray|dead (animal|bird))\b/],
  ['Mailboxes and packages', /\b(mail ?box(es)?|packages?|parcels?|mail room)\b/],
  ['Lighting', /\b(lights?|lamps?|bulbs?|lighting|light ?post)\b/],
  ['Roof and gutters', /\b(roof|gutters?|downspouts?|shingles?|skylight|chimney)\b/],
  ['Drainage and standing water', /\b(flood(ed|ing|s)?|standing water|puddles?|drainage|storm drain|water pooling|pooling water)\b/],
  ['Heating and cooling', /\b(a\/?c|air condition(er|ing)|hvac|furnace|heater|heating|thermostat|condenser)\b(?<!water heater)/],
  ['Water leak', /\b(leak(s|ed|ing|y)?|burst|dripping|drips?|water (stain|damage|coming)|wet (ceiling|wall|carpet))\b/],
  ['Plumbing', /\b(plumbing|toilets?|sinks?|faucets?|showers?|tubs?|clog(s|ged)?|drains?|sewage|sewer|pipes?|hot water|water heater|water pressure|no water|hose bib|spigot)\b/],
  ['Gates, fences and locks', /\b(fenc\w*|enclosures?)\b.{0,60}\b(rot\w*|broken|leaning|falling|fell|down|damaged|missing)\b/], // a rotting fence around the dumpsters is a fence job
  ['Trash and cleaning', /\b(trash|garbage|dumpsters?|recycling|litter|junk|dog (poop|waste)|graffiti|mattress|smells?|dirty|cleaning)\b/],
  ['Parking and towing', /\b(parking|parked|tow(ed|ing)?|cars?|vehicles?|trucks?|potholes?|carport|driveway)\b/],
  ['Gates, fences and locks', /\b(gates?|fenc(e|es|ing)|locks?|locked|keypad|key fob|fobs?|keys?|intercom|call box)\b/],
  ['Pool and shared areas', /\b(pool|hot tub|spa|clubhouse|gym|grill|laundry|playground|courtyard|elevators?)\b/],
  ['Landscaping and trees', /\b(trees?|branch(es)?|limbs?|grass|lawn|weeds?|bushes|shrubs?|hedges?|mow(ed|ing)?|landscap\w*|irrigation|sprinklers?|mulch)\b/],
  ['Stairs, railings and walkways', /\b(stairs?|stairwell|steps?|railings?|handrails?|walkways?|sidewalks?|balcon(y|ies)|trip(ping)? hazard|landing)\b/],
  ['Windows and doors', /\b(windows?|doors?|glass|screens?|hinges?)\b/],
  ['Walls, siding and paint', /\b(walls?|siding|paint(ed|ing)?|stucco|bricks?|trim|foundation|cracks?|cracked|peeling|rotten|rotting|wood rot|mold|fa[cç]ades?|stone(work)?|(power|pressure)[ -]?wash\w*)\b/],
  ['Electrical', /\b(electric(al|ity)?|outlets?|breakers?|power|wires?|wiring|sparks?|sparking)\b/],
];
// Only a type this community uses. A board that changed its list still gets the ones it kept.
export const suggestType = (words, types) => { const w = words.toLowerCase(); return HINTS.find(([t, re]) => types.includes(t) && re.test(w))?.[0] ?? 'Other'; };
