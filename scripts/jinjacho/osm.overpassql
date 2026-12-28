[out:json][timeout:300];
area["ISO3166-2"="JP-{code}"][admin_level=4]->.p;
rel(area.p)["boundary"="administrative"]["admin_level"="7"];
map_to_area->.ms;
foreach.ms->.m(
  .m out tags;
  (
    nwr["amenity"="place_of_worship"]["religion"="shinto"](area.m);
    nwr["amenity"="place_of_worship"][!"religion"]["name"~"(神社|社|宮)$"](area.m);
  );
  out center tags;
);
