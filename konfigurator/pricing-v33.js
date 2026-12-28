/** Midlifeart V33 – sichere Preisberechnung, Original-WMD-Tabellen bleiben in pricing-v31.js. */
'use strict';
const {priceFor: originalPriceFor} = require('./pricing-v31');
const DIVISORS = Object.freeze({private:65, sell:55}); // Marge: 35 % bzw. 45 % vom Verkaufspreis

function priceFor(configuration) {
  // Zuerst weiterhin sämtliche Formate, WMD-Preise, Mengen und Extras durch V31 validieren.
  const validated = originalPriceFor(configuration);
  const qualityIncluded = validated.config.qty >= 50;

  // Ab 50 Exemplaren: Qualitätskontrolle ist inklusive. V31 darf dafür keinen
  // Zusatzpreis berechnen; Einschweißen und Autorenexemplar bleiben kostenpflichtig.
  // Die ursprüngliche Anfrage wurde bereits vollständig validiert.
  const old = qualityIncluded && validated.config.extras.check
    ? originalPriceFor({
        ...validated.config,
        extras: {...validated.config.extras, check:false}
      })
    : validated;

  // Die tatsächliche Leistung ist ab 50 Exemplaren immer enthalten.
  // Der bestehende Server erkennt anhand dieses Flags auch die Druckfreigabe.
  const config = qualityIncluded
    ? {...old.config, extras:{...old.config.extras, check:true}}
    : old.config;

  const divisor = DIVISORS[config.way];
  if (!divisor || !Number.isSafeInteger(old.wmdGrossCents)) {
    throw new Error('Ungültige Marge oder WMD-Preis.');
  }
  const printCents = Math.round(old.wmdGrossCents * 100 / divisor);
  const totalCents = printCents + old.extrasCents;
  if (!Number.isSafeInteger(totalCents) || totalCents <= 0) {
    throw new Error('Berechneter Preis ungültig.');
  }
  return {...old, config, printCents, totalCents, totalEuros:(totalCents/100).toFixed(2),
    orderProperties: {...old.orderProperties,
      'Qualitätskontrolle': qualityIncluded
        ? 'Ja (inklusive)'
        : config.extras.check ? 'Ja (+29 €)' : 'Nein (ohne Druckfreigabe)'
    }
  };
}
module.exports={priceFor};
