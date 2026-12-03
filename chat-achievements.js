{
  //   name: 'Secret Handshake',
  //   about: 'Knew the magic words',
  //   phrases: ['open sesame', 'abracadabra'],
  //   match: 'contains',
  //   hideInFamily: false
  // },
  /*
  CHAT ACHIEVEMENTS
  =================
  Achievements a player gets for typing something in the PUBLIC chat (private games and friend messages never count).

  How to add one: copy the example below, take away the two slashes at the start of each of its lines, and change it.
  Put a comma after each achievement's closing brace }. The list can have as many as you like.

    name          What the achievement is called. Every name must be different.
    about         (optional) The short line shown under the name.
    phrases       What they need to type. One phrase, or several in a list: any one of them earns it.
                  Capital letters and extra spaces do not matter.
    match         (optional) 'contains' (the default): the phrase anywhere in their message counts.
                  'whole': only a message that is exactly the phrase, nothing more.
    hideInFamily  (optional) true: players with Friendly family mode on never see this achievement,
                  not in the list, not on anybody's profile.

  The game server reads this file again by itself within about 15 seconds of a change: no restart needed.
  If something in it is wrong, the server keeps the last version that worked and writes what is wrong in its log.

  Note: this file is in the public GitHub repo, so anybody who looks there can see the phrases.
*/

module.exports = [

  // {
  //   name: 'Secret Handshake',
  //   about: 'Knew the magic words',
  //   phrases: ['open sesame', 'abracadabra'],
  //   match: 'contains',
  //   hideInFamily: false
  // },
  {
     name: 'My Nigga',
     about: 'For those who say the forbidden word in public',
     phrases: ['nigger', 'nigga'],
     match: 'contains',
     hideInFamily: true
   },
  {
     name: 'F-Bomb',
     about: 'Drop that other F word in public for this one',
     phrases: ['faggot'],
     match: 'contains',
     hideInFamily: true
  }

];
