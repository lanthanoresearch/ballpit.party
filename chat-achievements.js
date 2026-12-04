/*
  CHAT ACHIEVEMENTS
  =================
  Achievements a player gets for typing something in a chat. There are three lists below, one for each kind of chat:

    publicChat    counts only in the chat of the public world (the one everybody shares)
    privateChat   counts only in private chats: the chat of a private game, and messages between friends
    anyChat       counts in any of them

  How to add one: copy the example in a list, take away the two slashes at the start of each of its lines, and change it.
  Put a comma after each achievement's closing brace }. A list can have as many as you like, or none.

    name          What the achievement is called. Every name must be different (in all three lists together).
    about         (optional) The short line shown under the name.
    phrases       What they need to type. One phrase, or several in a list: any one of them earns it.
                  Capital letters and extra spaces do not matter.
    match         (optional) 'contains' (the default): the phrase anywhere in their message counts.
                  'whole': only a message that is exactly the phrase, nothing more.
    hideInFamily  (optional) true: players with Friendly family mode on never see this achievement,
                  not in the list, not on anybody's profile.

  Players see the name and the about line in their achievements list (marked Public chat, Private chat or Any chat),
  never the phrases.

  The game server reads this file again by itself within about 15 seconds of a change: no restart needed, and
  players who are on get the new list at once. If something in it is wrong, the server keeps the last version
  that worked and writes what is wrong in its log.

  Note: this file is in the public GitHub repo, so anybody who looks there can see the phrases.
*/

module.exports = {

  publicChat: [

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
  },
    {
     name: 'RNF',
     about: 'Drop all three of the no-no words in public',
     phrases: ['retarded nigger faggot'],
     match: 'whole',
     hideInFamily: true
  },

  ],

  privateChat: [

    // {
    //   name: 'Inside Joke',
    //   about: 'Said it where only friends could hear',
    //   phrases: ['you had to be there'],
    //   match: 'contains',
    //   hideInFamily: false
    // },

  ],

  anyChat: [

    // {
    //   name: 'Hello World',
    //   about: 'Said hello anywhere',
    //   phrases: 'hello world',
    //   match: 'whole',
    //   hideInFamily: false
    // },

  ]

};
