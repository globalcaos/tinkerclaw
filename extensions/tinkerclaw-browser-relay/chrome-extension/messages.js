/**
 * What the update part says, in the browser's language. The words Chrome itself puts on its buttons
 * ("Allow on every visit", "Loaded from:", "Options") are quoted exactly as that language shows them.
 * `error` has one text per UpdateError code.
 */
const en = {
  title: "Updates",
  version: (v) => `You have version ${v}.`,
  installed: (v) => `Done. You now have version ${v}.`,
  checking: "Looking for a newer version…",
  upToDate: "You have the latest version. New ones will install themselves.",
  lapsed:
    "One step is left, so that new versions install themselves. Press the button below. Chrome will ask: choose “Allow on every visit”.",
  noFolder:
    "This extension can update itself. It only has to know, once, which folder it is installed in. When you have chosen it, Chrome will ask if it may edit its files: press “Allow”.",
  noFolderNew: (v) =>
    `Version ${v} is ready. To install it, this extension has to know, once, which folder it is installed in. When you have chosen it, Chrome will ask if it may edit its files: press “Allow”.`,
  ready: (v) =>
    `Version ${v} is ready. Press Update. If Chrome asks about the folder, choose “Allow on every visit” and the next versions will install themselves.`,
  readyAlone: (v) =>
    `Version ${v} is ready. It will install itself when your shared tabs are not being used. You can also press Update now.`,
  readyPermissions: (v, list) =>
    `Version ${v} is ready, and it asks Chrome for something new: ${list}. It is installed only if you press Update. If the icon disappears afterwards, open chrome://extensions and turn the extension on again.`,
  installing:
    "Installing. Please do not close Chrome. This page will close and open again by itself.",
  denied:
    "Chrome did not give access to the folder, so nothing has changed. Press the button again and choose “Allow on every visit”, or “Allow” if that is not there.",
  choose: "Choose the folder",
  which: "Which folder is it?",
  whichHint:
    "Chrome opens this extension's page. Go down to the end of it: the folder is the one after “Loaded from:”. Then come back to this tab.",
  update: "Update",
  allow: "Allow",
  iconTitle: "There is a new version of this extension. Right-click here and choose “Options”.",
  error: {
    "wrong-folder":
      "That is not the folder this extension runs from, so nothing has changed. Press “Which folder is it?” to find the right one.",
    "bad-files":
      "What arrived is not a complete new version, so nothing has been installed. This is tried again by itself.",
    "bad-signature":
      "The new version is not signed by its author, so it has not been installed. Please tell the person who looks after your assistant.",
    write:
      "Chrome could not write the new files. The version you had is back in place and works as before. Press Update to try again.",
    interrupted:
      "An update was cut short. Press Update and allow the folder: first everything goes back to how it was.",
    undone: "An update was cut short. Everything is back to how it was. Press Update to try again.",
    "not-reloaded":
      "The new version is in the folder, but Chrome still runs the old one. Open chrome://extensions and press the round arrow on this extension.",
    unreachable:
      "Your assistant does not answer right now, so it is not known if there is a newer version. This is tried again every few hours.",
    unauthorized: "Your assistant did not accept the token. Check the one written below.",
    unsupported: "Your assistant does not offer updates yet. They will come when it is upgraded.",
  },
};

const es = {
  title: "Actualizaciones",
  version: (v) => `Tienes la versión ${v}.`,
  installed: (v) => `Hecho. Ahora tienes la versión ${v}.`,
  checking: "Mirando si hay una versión nueva…",
  upToDate: "Tienes la última versión. Las nuevas se instalarán solas.",
  lapsed:
    "Falta un paso para que las versiones nuevas se instalen solas. Pulsa el botón de abajo. Chrome te preguntará: elige «Permitir en todas las visitas».",
  noFolder:
    "Esta extensión puede actualizarse sola. Solo tiene que saber, una vez, en qué carpeta está instalada. Cuando la elijas, Chrome te preguntará si puede editar sus archivos: pulsa «Permitir».",
  noFolderNew: (v) =>
    `La versión ${v} está lista. Para instalarla, la extensión tiene que saber, una vez, en qué carpeta está instalada. Cuando la elijas, Chrome te preguntará si puede editar sus archivos: pulsa «Permitir».`,
  ready: (v) =>
    `La versión ${v} está lista. Pulsa Actualizar. Si Chrome pregunta por la carpeta, elige «Permitir en todas las visitas» y las próximas se instalarán solas.`,
  readyAlone: (v) =>
    `La versión ${v} está lista. Se instalará sola cuando no se estén usando tus pestañas compartidas. También puedes pulsar Actualizar ahora.`,
  readyPermissions: (v, list) =>
    `La versión ${v} está lista y le pide a Chrome algo nuevo: ${list}. Solo se instala si pulsas Actualizar. Si después desaparece el icono, abre chrome://extensions y vuelve a activar la extensión.`,
  installing:
    "Instalando. No cierres Chrome, por favor. Esta página se cerrará y volverá a abrirse sola.",
  denied:
    "Chrome no ha dado acceso a la carpeta, así que no ha cambiado nada. Pulsa otra vez el botón y elige «Permitir en todas las visitas», o «Permitir» si esa no sale.",
  choose: "Elegir la carpeta",
  which: "¿Qué carpeta es?",
  whichHint:
    "Chrome abre la página de esta extensión. Baja hasta el final: la carpeta es la que sale tras «Cargado desde:». Después vuelve a esta pestaña.",
  update: "Actualizar",
  allow: "Permitir",
  iconTitle:
    "Hay una versión nueva de esta extensión. Haz clic aquí con el botón derecho y elige «Opciones».",
  error: {
    "wrong-folder":
      "Esa no es la carpeta que usa la extensión, así que no ha cambiado nada. Pulsa «¿Qué carpeta es?» para ver cuál es.",
    "bad-files":
      "Lo que ha llegado no es una versión completa, así que no se ha instalado nada. Se volverá a probar sin que hagas nada.",
    "bad-signature":
      "La versión nueva no está firmada por su autor, así que no se ha instalado. Avisa a quien lleva tu asistente.",
    write:
      "Chrome no ha podido escribir los archivos nuevos. La versión que tenías está otra vez en su sitio y funciona como antes. Pulsa Actualizar para volver a probar.",
    interrupted:
      "Una actualización se quedó a medias. Pulsa Actualizar y permite la carpeta: primero se deja todo como estaba.",
    undone:
      "Una actualización se quedó a medias. Todo vuelve a estar como antes. Pulsa Actualizar para volver a probar.",
    "not-reloaded":
      "La versión nueva está en la carpeta, pero Chrome sigue con la anterior. Abre chrome://extensions y pulsa la flecha redonda de esta extensión.",
    unreachable:
      "Tu asistente no responde ahora mismo y no se sabe si hay una versión nueva. Se vuelve a mirar cada pocas horas.",
    unauthorized: "Tu asistente no ha aceptado el token. Revisa el que está escrito más abajo.",
    unsupported: "Tu asistente todavía no ofrece actualizaciones. Llegarán cuando se actualice él.",
  },
};

const ca = {
  title: "Actualitzacions",
  version: (v) => `Tens la versió ${v}.`,
  installed: (v) => `Fet. Ara tens la versió ${v}.`,
  checking: "Mirant si hi ha una versió nova…",
  upToDate: "Tens l'última versió. Les noves s'instal·laran soles.",
  lapsed:
    "Falta un pas perquè les versions noves s'instal·lin soles. Prem el botó de sota. Chrome t'ho preguntarà: tria «Permet en cada visita».",
  noFolder:
    "Aquesta extensió es pot actualitzar sola. Només ha de saber, una vegada, a quina carpeta està instal·lada. Quan la triïs, Chrome et preguntarà si pot editar-ne els fitxers: prem «Permet».",
  noFolderNew: (v) =>
    `La versió ${v} està a punt. Per instal·lar-la, l'extensió ha de saber, una vegada, a quina carpeta està instal·lada. Quan la triïs, Chrome et preguntarà si pot editar-ne els fitxers: prem «Permet».`,
  ready: (v) =>
    `La versió ${v} està a punt. Prem Actualitza. Si Chrome pregunta per la carpeta, tria «Permet en cada visita» i les pròximes s'instal·laran soles.`,
  readyAlone: (v) =>
    `La versió ${v} està a punt. S'instal·larà sola quan no es facin servir les teves pestanyes compartides. També pots prémer Actualitza ara.`,
  readyPermissions: (v, list) =>
    `La versió ${v} està a punt i demana a Chrome una cosa nova: ${list}. Només s'instal·la si prems Actualitza. Si després desapareix la icona, obre chrome://extensions i torna a activar l'extensió.`,
  installing:
    "Instal·lant. No tanquis Chrome, si us plau. Aquesta pàgina es tancarà i es tornarà a obrir sola.",
  denied:
    "Chrome no ha donat accés a la carpeta, així que no ha canviat res. Torna a prémer el botó i tria «Permet en cada visita», o «Permet» si aquesta no hi és.",
  choose: "Tria la carpeta",
  which: "Quina carpeta és?",
  whichHint:
    "Chrome obre la pàgina d'aquesta extensió. Baixa fins al final: la carpeta és la que surt després de «Carregat des de:». Després torna a aquesta pestanya.",
  update: "Actualitza",
  allow: "Permet",
  iconTitle:
    "Hi ha una versió nova d'aquesta extensió. Fes clic aquí amb el botó dret i tria «Opcions».",
  error: {
    "wrong-folder":
      "Aquesta no és la carpeta que fa servir l'extensió, així que no ha canviat res. Prem «Quina carpeta és?» per veure quina és.",
    "bad-files":
      "El que ha arribat no és una versió completa, així que no s'ha instal·lat res. Es tornarà a provar sense que facis res.",
    "bad-signature":
      "La versió nova no està signada pel seu autor, així que no s'ha instal·lat. Avisa qui porta el teu assistent.",
    write:
      "Chrome no ha pogut escriure els fitxers nous. La versió que tenies torna a ser al seu lloc i funciona com abans. Prem Actualitza per tornar-ho a provar.",
    interrupted:
      "Una actualització va quedar a mitges. Prem Actualitza i permet la carpeta: primer es deixa tot com estava.",
    undone:
      "Una actualització va quedar a mitges. Tot torna a estar com abans. Prem Actualitza per tornar-ho a provar.",
    "not-reloaded":
      "La versió nova és a la carpeta, però Chrome continua amb l'anterior. Obre chrome://extensions i prem la fletxa rodona d'aquesta extensió.",
    unreachable:
      "El teu assistent no respon ara mateix i no se sap si hi ha una versió nova. Es torna a mirar cada poques hores.",
    unauthorized: "El teu assistent no ha acceptat el token. Revisa el que hi ha escrit més avall.",
    unsupported:
      "El teu assistent encara no ofereix actualitzacions. Arribaran quan s'actualitzi ell.",
  },
};

export const LANGUAGES = { en, es, ca };

/** The texts in the browser's language; English for any other one. */
export function pageText(language = chrome.i18n.getUILanguage()) {
  return LANGUAGES[language.toLowerCase().split("-")[0]] ?? en;
}
