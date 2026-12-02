// Engine (base product) part of every county transform: the property core that gives each
// property its identity. A county transform only maps its source fields; it never builds the Seed.
//
// Why here and not per county (2026-11-10): the Seed group's CID is the property ID. Four county
// transforms each built the Seed themselves and skipped it when a parcel had no address, so every
// address-less parcel got the same empty Seed and the same property ID (Rock Island #101: 7,168
// parcels collapsed into one). Building it once, here, makes that mistake impossible per county.

export const link = (f) => ({ '/': `./${f}` });

/**
 * Write parcel, property, address and the relationships that tie them, into `files`, `seed` and
 * `county` (the caller's Seed and County relationship objects).
 *  base      { source_http_request, request_identifier }: this record's own request
 *  parcelId  the county's parcel identifier
 *  property  extra property.json fields (property_type etc.)
 *  address   address.json fields; unnormalized_address may be null when the source has none,
 *            and the address is still written, so the Seed always carries this record's request
 */
export function propertyCore({ files, seed, county, base, parcelId, property = {}, address = {} }) {
  files['parcel.json'] = { ...base, parcel_identifier: parcelId };
  files['property.json'] = { ...base, parcel_identifier: parcelId, ...property };
  files['relationship_property_parcel.json'] = { from: link('property.json'), to: link('parcel.json') };
  county.property_has_parcel = [link('relationship_property_parcel.json')];

  files['address.json'] = { ...base, unnormalized_address: null, ...address };
  files['relationship_address_parcel.json'] = { from: link('address.json'), to: link('parcel.json') };
  files['relationship_property_address.json'] = { from: link('property.json'), to: link('address.json') };
  seed.address_has_parcel = link('relationship_address_parcel.json');
  county.property_has_address = link('relationship_property_address.json');
}
