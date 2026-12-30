// Same made-up names as the backend's privacy.py (Hide Usernames),
// for names the QAM keeps itself (favorites).
const ADJ = ["Sunny", "Quiet", "Brave", "Lucky", "Swift", "Cozy", "Bright", "Calm", "Clever", "Gentle", "Happy", "Jolly",
  "Mellow", "Nimble", "Plucky", "Rapid", "Shy", "Sleepy", "Snappy", "Witty", "Bold", "Breezy", "Fuzzy", "Zesty"];
const ANIMALS = ["Otter", "Fox", "Panda", "Falcon", "Koala", "Badger", "Heron", "Lynx", "Moose", "Owl", "Puffin", "Raven",
  "Seal", "Tiger", "Wombat", "Yak", "Bison", "Gecko", "Hare", "Lemur", "Marten", "Newt", "Quokka", "Sparrow"];
const PLACES = ["Hangout", "Lounge", "Corner", "Clubhouse", "Hideout", "Den", "Arcade", "Cafe", "Garage", "Workshop",
  "Basement", "Treehouse", "Harbor", "Station", "Outpost", "Tavern"];

function hash(s: string) {
  let h = 2166136261;
  for (const b of new TextEncoder().encode(s)) h = Math.imul(h ^ b, 16777619) >>> 0;
  return h >>> 0;
}

export function personAlias(name: string) {
  if (!name) return name;
  return name
    .split(",")
    .map((part) => {
      const trimmed = part.trim();
      if (!trimmed) return trimmed;
      const h = hash("p:" + trimmed);
      return `${ADJ[h % ADJ.length]} ${ANIMALS[Math.floor(h / 97) % ANIMALS.length]}`;
    })
    .join(", ");
}

export function serverAlias(name: string) {
  if (!name) return name;
  const h = hash("s:" + name);
  return `${ADJ[Math.floor(h / 7) % ADJ.length]} ${PLACES[Math.floor(h / 131) % PLACES.length]}`;
}

export function voiceChannelAlias(name: string) {
  if (!name) return name;
  const h = hash("vc:" + name);
  return `${ADJ[Math.floor(h / 11) % ADJ.length]} Room`;
}
